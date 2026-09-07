import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  createCanonicalObject,
  createEmptyCanonicalRegistry,
  parseCanonicalId,
} from "../../src/domain/canonical-identity.ts";
import { loadValueObservationSet } from "../../src/evaluation/value-observation.ts";
import type { TodayRuntimeInputFile } from "../../src/today/today-runtime-input.ts";

const temporaryDirectories: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
const projectRoot = path.resolve(import.meta.dir, "../..");
const cliPath = path.join(projectRoot, "src/cli/brain.ts");
const canonicalId = parseCanonicalId("cnt_01J30000000000000000000001");

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function workspace(): Promise<{ runtimeDirectory: string; inputPath: string }> {
  const directory = await mkdtemp(path.join(tmpdir(), "osborn-today-cli-"));
  temporaryDirectories.push(directory);
  return {
    runtimeDirectory: path.join(directory, "runtime"),
    inputPath: path.join(directory, "today-input.json"),
  };
}

function input(now = new Date()): TodayRuntimeInputFile {
  const occurredAt = new Date(now.getTime() - 86_400_000).toISOString();
  const detectedAt = new Date(now.getTime() - 60_000).toISOString();
  const registry = createCanonicalObject(createEmptyCanonicalRegistry(), {
    canonicalId,
    objectType: "decision",
    path: "decisions/live-scope.md",
    slug: "decisions/live-scope",
    occurredAt,
  });
  return {
    schema_version: "osborn-today-runtime-input-v1",
    sourceEventOffset: 1,
    registry,
    authorizedCanonicalIds: [canonicalId],
    candidates: [
      {
        canonicalId,
        category: "contradiction",
        kind: "verified_contradiction",
        title: "Review one verified live contradiction",
        path: "decisions/live-scope.md",
        sensitivity: "internal",
        provenance: [
          {
            sourceEventId: "evt_01J30000000000000000000001",
            sourceUrl: "capture://telegram/live-scope",
            capturedAt: occurredAt,
          },
        ],
        detectedAt,
        severity: "high",
        verified: true,
      },
    ],
    cardBudget: 3,
  };
}

async function runCli(
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const process = Bun.spawn([processExecPath(), cliPath, ...args], {
    cwd: projectRoot,
    env: { ...Bun.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

function processExecPath(): string {
  const executable = Bun.which("bun");
  if (!executable) throw new Error("Bun executable is unavailable");
  return executable;
}

describe("brain today CLI", () => {
  it("defaults delivery to dry-run and never requires credentials or writes runtime state", async () => {
    const target = await workspace();
    await writeFile(target.inputPath, JSON.stringify(input()), { mode: 0o600 });

    const run = await runCli(
      [
        "today",
        "deliver",
        "--runtime-dir",
        target.runtimeDirectory,
        "--input",
        target.inputPath,
        "--json",
      ],
      { CRON_SECRET: "" },
    );
    const result = JSON.parse(run.stdout);

    expect(run.exitCode).toBe(0);
    expect(run.stderr).toBe("");
    expect(result).toMatchObject({ state: "dry_run", delivered: 0, skipped: 0 });
    expect(result.previews).toHaveLength(1);
    expect(
      await Bun.file(path.join(target.runtimeDirectory, "today-delivery.sqlite")).exists(),
    ).toBe(false);
    expect(
      await Bun.file(path.join(target.runtimeDirectory, "value-observations.json")).exists(),
    ).toBe(false);
  });

  it("reports no_input without sending or creating a C-09 active day", async () => {
    const target = await workspace();

    const run = await runCli([
      "today",
      "deliver",
      "--runtime-dir",
      target.runtimeDirectory,
      "--json",
    ]);

    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      state: "no_input",
      delivered: 0,
      skipped: 0,
      previews: [],
    });
    expect(
      await Bun.file(path.join(target.runtimeDirectory, "value-observations.json")).exists(),
    ).toBe(false);
  });

  it("delivers live through PA, pulls a same-day callback, and records one real receipt", async () => {
    const target = await workspace();
    await writeFile(target.inputPath, JSON.stringify(input()), { mode: 0o600 });
    let callbackData = "";
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method === "POST") {
          const body = (await request.json()) as { buttons: { callback_data: string }[] };
          callbackData = body.buttons[1]?.callback_data ?? "";
          return Response.json({ ok: true, status: "delivered", message_id: "991" });
        }
        const cardId = callbackData.split(":")[2];
        return Response.json({
          ok: true,
          receipts: [
            {
              receipt_id: "tgcb_01J50000000000000000000001",
              card_id: cardId,
              action: "a",
              occurred_at: new Date().toISOString(),
            },
          ],
        });
      },
    });
    servers.push(server);
    const common = [
      "--runtime-dir",
      target.runtimeDirectory,
      "--pa-base-url",
      server.url.toString(),
      "--json",
    ] as const;
    const environment = { CRON_SECRET: "today-test-secret-at-least-16" };

    const delivery = await runCli(
      ["today", "deliver", "--input", target.inputPath, "--live", ...common],
      environment,
    );
    const operations = await runCli([
      "today",
      "operations",
      "--maintenance-minutes",
      "2",
      "--queue-opening",
      "1",
      "--queue-arrivals",
      "0",
      "--queue-handled",
      "1",
      "--queue-closing",
      "0",
      "--runtime-dir",
      target.runtimeDirectory,
      "--json",
    ]);
    const receipts = await runCli(["today", "receipts", ...common], environment);
    const evidence = await loadValueObservationSet(
      path.join(target.runtimeDirectory, "value-observations.json"),
      new Date().toISOString(),
    );

    expect(delivery.exitCode).toBe(0);
    expect(JSON.parse(delivery.stdout)).toMatchObject({ state: "delivered", delivered: 1 });
    expect(operations.exitCode).toBe(0);
    expect(JSON.parse(operations.stdout)).toEqual({
      state: "recorded",
      observationUpdated: false,
    });
    expect(receipts.exitCode).toBe(0);
    expect(JSON.parse(receipts.stdout)).toEqual({ applied: 1, duplicates: 0, rejected: 0 });
    expect(evidence.observations).toHaveLength(1);
    expect(evidence.observations[0]?.cards[0]).toMatchObject({
      positive_action: true,
      useful: true,
    });
  });

  it("fails closed when live mode has no bearer secret", async () => {
    const target = await workspace();
    await writeFile(target.inputPath, JSON.stringify(input()), { mode: 0o600 });

    const run = await runCli(
      [
        "today",
        "deliver",
        "--runtime-dir",
        target.runtimeDirectory,
        "--input",
        target.inputPath,
        "--live",
        "--json",
      ],
      { CRON_SECRET: "" },
    );

    expect(run.exitCode).toBe(2);
    expect(run.stdout).toBe("");
    expect(JSON.parse(run.stderr)).toMatchObject({ error: "invalid_configuration" });
  });

  it("creates, verifies, and retains a bounded recovery snapshot", async () => {
    const target = await workspace();
    const runtimeInput = path.join(target.runtimeDirectory, "today-input.json");
    const backupRoot = path.join(path.dirname(target.runtimeDirectory), "backups");
    await mkdir(target.runtimeDirectory, { recursive: true });
    await writeFile(runtimeInput, JSON.stringify(input()), { mode: 0o600 });

    const run = await runCli([
      "today",
      "backup",
      "--runtime-dir",
      target.runtimeDirectory,
      "--backup-root",
      backupRoot,
      "--retain",
      "2",
      "--json",
    ]);

    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      state: "created",
      verified: true,
      retention: { retained: 1, pruned: 0, skipped: 0 },
    });
  });
});
