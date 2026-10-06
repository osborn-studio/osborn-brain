import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startMachineRunner } from "../../src/cloud-machine/runner.ts";
import { PaTransportError } from "../../src/cloud-machine/transport.ts";

// Deterministic scheduler: the runner's next tick is recorded, never run by a real timer.
function harness(outcomes: Array<string | Error>) {
  const root = mkdtempSync(path.join(tmpdir(), "runner-"));
  let paused = false;
  const store = {
    setPaused: (value: boolean) => {
      paused = value;
    },
    isPaused: () => paused,
  };
  const reports: unknown[] = [];
  let calls = 0;
  let pauseOnTick: string | null = null;
  const worker = {
    async tick() {
      const next = outcomes[Math.min(calls++, outcomes.length - 1)];
      if (next instanceof Error) throw next;
      if (pauseOnTick && next !== "paused") paused = true;
      return next;
    },
    pauseReason: () => pauseOnTick,
    beginDrain() {},
    reportRunner(health: unknown) {
      reports.push(health);
    },
  };
  const delays: number[] = [];
  let pending: (() => void) | undefined;
  let clock = Date.parse("2026-10-06T09:00:00Z");
  const logs: string[] = [];
  const runner = startMachineRunner(worker as never, store as never, root, {
    schedule: (fn, ms) => {
      delays.push(ms);
      pending = fn;
      return 0 as never;
    },
    clear: () => {},
    now: () => clock,
    log: (line) => logs.push(line),
  });
  const step = async () => {
    await runner.settled();
    const fn = pending;
    pending = undefined;
    clock += delays.at(-1) ?? 0;
    fn?.();
    await runner.settled();
  };
  return {
    runner,
    step,
    delays,
    logs,
    reports,
    isPaused: () => paused,
    setPaused: (value: boolean) => {
      paused = value;
    },
    setPauseOnTick: (reason: string) => {
      pauseOnTick = reason;
    },
    calls: () => calls,
  };
}

describe("machine runner", () => {
  test("retries transient PA errors with doubling backoff instead of pausing", async () => {
    const h = harness([
      new PaTransportError("pa_unavailable"),
      new PaTransportError("transport_outcome_unknown"),
      new PaTransportError("pa_unavailable"),
      "empty",
    ]);
    await h.runner.settled();
    expect(h.isPaused()).toBe(false);
    expect(h.delays).toEqual([60_000]);
    await h.step();
    await h.step();
    expect(h.delays).toEqual([60_000, 120_000, 240_000]);
    expect(h.isPaused()).toBe(false);
    await h.step();
    // Success resets to normal polling.
    expect(h.delays.at(-1)).toBe(30_000);
    expect(h.calls()).toBe(4);
    const retrying = h.logs.map((l) => JSON.parse(l)).filter((l) => l.state === "retrying");
    expect(retrying).toHaveLength(3);
    expect(retrying[0]).toEqual({
      component: "pa-machine",
      state: "retrying",
      reason: "pa_unavailable",
      attempt: 1,
      retry_in_ms: 60_000,
      at: "2026-10-06T09:00:00.000Z",
    });
    expect(h.reports.at(-1)).toMatchObject({ state: "ok", reason: null, attempts: 0 });
  });

  test("caps the backoff at 30 minutes and keeps retrying", async () => {
    const h = harness([new PaTransportError("pa_unavailable")]);
    await h.runner.settled();
    for (let i = 0; i < 8; i += 1) await h.step();
    expect(h.delays.slice(-3)).toEqual([1_800_000, 1_800_000, 1_800_000]);
    expect(h.isPaused()).toBe(false);
    expect(h.reports.at(-1)).toMatchObject({
      state: "retrying",
      reason: "pa_unavailable",
      attempts: 9,
    });
  });

  test.each([
    "journal_conflict",
    "receipt_invalid",
    "scope_denied",
    "machine_disabled",
    "low_disk",
    "something_else",
  ])("%s still pauses durably, with a timestamp and visible reason", async (reason) => {
    const h = harness([
      reason === "scope_denied" || reason === "machine_disabled"
        ? new PaTransportError(reason)
        : new Error(reason),
    ]);
    await h.runner.settled();
    expect(h.isPaused()).toBe(true);
    const line = JSON.parse(h.logs.at(-1) as string);
    expect(line).toEqual({
      component: "pa-machine",
      state: "paused",
      reason: reason === "something_else" ? "inspection_required" : reason,
      at: "2026-10-06T09:00:00.000Z",
    });
    expect(h.reports.at(-1)).toMatchObject({
      state: "paused",
      reason: line.reason,
      since: line.at,
    });
  });

  test("never logs exception details", async () => {
    const h = harness([new Error("secret article text sk-123")]);
    await h.runner.settled();
    expect(h.logs.join("\n")).not.toContain("secret");
    expect(h.logs.join("\n")).not.toContain("sk-123");
  });

  test("keeps the recorded pause reason while paused, and labels an operator pause", async () => {
    const h = harness([new Error("journal_conflict"), "paused"]);
    await h.runner.settled();
    await h.step();
    expect(h.reports.at(-1)).toMatchObject({ state: "paused", reason: "journal_conflict" });
    const op = harness(["paused"]);
    await op.runner.settled();
    expect(op.reports).toHaveLength(1);
    expect(op.reports[0]).toMatchObject({ state: "ok" });
  });

  test("a pause the worker applies during a tick is reported with its reason, never as success", async () => {
    const h = harness(["empty", "held", "paused"]);
    await h.runner.settled();
    const lastSuccess = (h.reports.at(-1) as { last_success_at: string }).last_success_at;
    h.setPauseOnTick("BRAIN_PUBLICATION_CONFLICT");
    await h.step();
    expect(h.isPaused()).toBe(true);
    expect(h.reports.at(-1)).toMatchObject({
      state: "paused",
      reason: "BRAIN_PUBLICATION_CONFLICT",
      last_success_at: lastSuccess,
    });
    await h.step();
    expect(h.reports.at(-1)).toMatchObject({
      state: "paused",
      reason: "BRAIN_PUBLICATION_CONFLICT",
    });
  });

  test("an operator pause is labelled as such", async () => {
    const h = harness(["paused"]);
    h.setPaused(true);
    await h.step();
    expect(h.reports.at(-1)).toMatchObject({ state: "paused", reason: "paused_by_operator" });
  });
});
