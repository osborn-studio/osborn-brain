import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Ajv from "ajv";

import captureResultSchema from "../../config/capture-result.schema.json" with { type: "json" };
import type { CaptureResult } from "../../src/capture/capture-service.ts";

const temporaryDirectories: string[] = [];
const projectRoot = path.resolve(import.meta.dir, "../..");
const cliPath = path.join(projectRoot, "src/cli/brain.ts");
const validateCaptureResult = new Ajv({ allErrors: true, strict: true }).compile(
  captureResultSchema,
);

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function createRuntimePath(label: string): Promise<string> {
  const parent = await mkdtemp(path.join(tmpdir(), `osborn-cli-${label}-`));
  temporaryDirectories.push(parent);
  return path.join(parent, "runtime");
}

async function runCli(args: readonly string[]): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}> {
  const startedAt = performance.now();
  const process = Bun.spawn([processExecPath(), cliPath, ...args], {
    cwd: projectRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { exitCode, stdout, stderr, durationMs: performance.now() - startedAt };
}

function processExecPath(): string {
  const executable = Bun.which("bun");
  if (!executable) throw new Error("Bun executable is unavailable");
  return executable;
}

describe("brain capture CLI", () => {
  it("captures once, returns an idempotent duplicate, and stays below the 15-second median", async () => {
    const runtimeDirectory = await createRuntimePath("valid");
    const args = [
      "capture",
      "--text",
      "Record one deterministic CLI capture.",
      "--title",
      "CLI capture",
      "--runtime-dir",
      runtimeDirectory,
      "--idempotency-key",
      "capture:test:cli",
      "--json",
    ] as const;
    const runs = [];
    for (let index = 0; index < 5; index++) runs.push(await runCli(args));
    const results = runs.map((run) => JSON.parse(run.stdout) as CaptureResult);

    expect(runs.every((run) => run.exitCode === 0 && run.stderr === "")).toBe(true);
    expect(results[0]?.status).toBe("captured");
    expect(results.slice(1).every((result) => result.status === "duplicate")).toBe(true);
    expect(new Set(results.map((result) => result.canonical_id)).size).toBe(1);
    expect(results.every((result) => result.sensitivity === "internal")).toBe(true);
    expect(results.every((result) => validateCaptureResult(result))).toBe(true);
    const durations = runs.map((run) => run.durationMs).sort((left, right) => left - right);
    expect(durations[Math.floor(durations.length / 2)]).toBeLessThan(15_000);
  });

  it("returns validation exit code 2 for empty and restricted input without echoing input", async () => {
    const emptyRuntime = await createRuntimePath("empty");
    const restrictedRuntime = await createRuntimePath("restricted");
    const empty = await runCli(["capture", "--text", "", "--runtime-dir", emptyRuntime, "--json"]);
    const restricted = await runCli([
      "capture",
      "--text",
      "do-not-echo-this-restricted-fixture",
      "--sensitivity",
      "restricted",
      "--runtime-dir",
      restrictedRuntime,
      "--json",
    ]);

    expect(empty.exitCode).toBe(2);
    expect(restricted.exitCode).toBe(2);
    expect(restricted.stderr).not.toContain("do-not-echo-this-restricted-fixture");
  });
});
