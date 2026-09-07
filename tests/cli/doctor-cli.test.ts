import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Ajv from "ajv";

import doctorReportSchema from "../../config/doctor-report.schema.json" with { type: "json" };
import { resolveFrozenGbrainUpstreamPath } from "../../src/integrations/gbrain-upstream.ts";
import { SQLiteEventLedger } from "../../src/storage/sqlite-event-ledger.ts";

const temporaryDirectories: string[] = [];
const projectRoot = path.resolve(import.meta.dir, "../..");
const cliPath = path.join(projectRoot, "src/cli/brain.ts");
const upstreamPath = resolveFrozenGbrainUpstreamPath({ projectRoot });
const validateDoctorReport = new Ajv({ allErrors: true, strict: true }).compile(doctorReportSchema);

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function createRuntime(): Promise<string> {
  const root = process.env.TEST_TMPDIR ?? tmpdir();
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(path.join(root, "osborn-doctor-cli-"));
  temporaryDirectories.push(directory);
  return path.join(directory, "runtime");
}

async function runCli(args: readonly string[]) {
  const executable = Bun.which("bun");
  if (!executable) throw new Error("Bun executable is unavailable");
  const process = Bun.spawn([executable, cliPath, ...args], {
    cwd: projectRoot,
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

describe("brain doctor CLI", () => {
  it("emits a schema-valid red JSON report for a disconnected runtime", async () => {
    const runtime = await createRuntime();
    await mkdir(runtime, { recursive: true });
    const ledger = new SQLiteEventLedger({ path: path.join(runtime, "ledger.sqlite") });
    await ledger.append({
      event_type: "projection.rebuilt",
      aggregate_type: "projection",
      aggregate_id: "doctor-fixture",
      occurred_at: "2026-07-18T20:00:00.000Z",
      actor: { actor_type: "system", actor_id: "doctor-test" },
      idempotency_key: "doctor:fixture:offset",
      causation_event_id: null,
      correlation_id: "cor_doctor_fixture",
      payload: { projection: "fixture" },
    });
    ledger.close();
    const result = await runCli([
      "doctor",
      "--runtime-dir",
      runtime,
      "--gbrain-home",
      path.join(runtime, "gbrain-home"),
      "--gbrain-upstream",
      upstreamPath,
      "--json",
    ]);
    const report = JSON.parse(result.stdout);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(report.status).toBe("red");
    expect(report.freshness).toBe("disconnected");
    expect(report.event_ledger_state).toBe("ok");
    expect(report.event_offset).toBe(1);
    expect(validateDoctorReport(report)).toBe(true);
  });

  it("emits a human red state with an actionable runbook and no raw paths", async () => {
    const runtime = await createRuntime();
    const result = await runCli([
      "doctor",
      "--runtime-dir",
      runtime,
      "--gbrain-home",
      path.join(runtime, "private-engine-home"),
      "--gbrain-upstream",
      upstreamPath,
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("OSBORN Brain doctor: RED");
    expect(result.stdout).toContain("Doctor and Freshness Runbook.md");
    expect(result.stdout).not.toContain(runtime);
    expect(result.stderr).toBe("");
  });
});
