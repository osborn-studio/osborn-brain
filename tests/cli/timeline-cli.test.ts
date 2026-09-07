import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import Ajv from "ajv";

import timelineResultSchema from "../../config/timeline-result.schema.json" with { type: "json" };
import { parseCanonicalId } from "../../src/domain/canonical-identity.ts";
import { SQLiteEventLedger } from "../../src/storage/sqlite-event-ledger.ts";

const SUBJECT = parseCanonicalId("cnt_01J40000000000000000000011");
const EVIDENCE = parseCanonicalId("cnt_01J40000000000000000000012");
const projectRoot = path.resolve(import.meta.dir, "../..");
const temporaryRoot = path.join(projectRoot, "runtime/test-tmp");
const cliPath = path.join(projectRoot, "src/cli/brain.ts");
const temporaryDirectories: string[] = [];
const validateResult = new Ajv({ allErrors: true, strict: true }).compile(timelineResultSchema);

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function createRuntime(): Promise<string> {
  await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(path.join(temporaryRoot, "timeline-cli-"));
  temporaryDirectories.push(directory);
  return path.join(directory, "runtime");
}

async function runCli(args: readonly string[]) {
  const executable = Bun.which("bun");
  if (!executable) throw new Error("Bun executable is unavailable");
  const subprocess = Bun.spawn([executable, cliPath, ...args], {
    cwd: projectRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    subprocess.exited,
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe("brain timeline CLI", () => {
  it("rebuilds for an evidenced as-of result and fails closed after ledger drift", async () => {
    const runtime = await createRuntime();
    await mkdir(runtime, { recursive: true });
    let ledger = new SQLiteEventLedger({ path: path.join(runtime, "ledger.sqlite") });
    await ledger.append({
      event_type: "decision.accepted",
      aggregate_type: "decision",
      aggregate_id: SUBJECT,
      occurred_at: "2026-07-16T12:00:00.000Z",
      actor: { actor_type: "user", actor_id: "timeline-cli-test" },
      idempotency_key: "timeline:cli:accepted",
      causation_event_id: null,
      correlation_id: "cor_timeline_cli",
      payload: {
        temporal_assertion: {
          subject_canonical_id: SUBJECT,
          predicate: "project.scope",
          value: "one-today-candidate",
          valid_from: "2026-07-16T00:00:00.000Z",
          evidence: {
            canonical_id: EVIDENCE,
            path: "decisions/summit.md",
            anchor: "L18-L20",
          },
        },
      },
    });
    ledger.close();

    const baseArgs = [
      "timeline",
      "--runtime-dir",
      runtime,
      "--canonical-id",
      SUBJECT,
      "--predicate",
      "project.scope",
      "--as-of",
      "2026-07-18T00:00:00.000Z",
      "--json",
    ] as const;
    const accepted = await runCli([...baseArgs, "--rebuild"]);
    const supported = JSON.parse(accepted.stdout);

    expect(accepted).toMatchObject({ exitCode: 0, stderr: "" });
    expect(supported).toMatchObject({
      state: "supported",
      required_event_offset: 1,
      projection_offset: 1,
      assertions: [
        {
          value: "one-today-candidate",
          evidence: { path: "decisions/summit.md", anchor: "L18-L20" },
        },
      ],
    });
    expect(validateResult(supported)).toBe(true);

    ledger = new SQLiteEventLedger({ path: path.join(runtime, "ledger.sqlite") });
    await ledger.append({
      event_type: "projection.rebuilt",
      aggregate_type: "projection",
      aggregate_id: "gbrain",
      occurred_at: "2026-07-18T01:00:00.000Z",
      actor: { actor_type: "system", actor_id: "timeline-cli-test" },
      idempotency_key: "timeline:cli:ledger-drift",
      causation_event_id: null,
      correlation_id: "cor_timeline_cli",
      payload: { projection: "gbrain" },
    });
    ledger.close();

    const staleRun = await runCli(baseArgs);
    const stale = JSON.parse(staleRun.stdout);
    expect(staleRun).toMatchObject({ exitCode: 1, stderr: "" });
    expect(stale).toMatchObject({
      state: "stale",
      required_event_offset: 2,
      projection_offset: 1,
      assertions: [],
    });
    expect(validateResult(stale)).toBe(true);
  });
});
