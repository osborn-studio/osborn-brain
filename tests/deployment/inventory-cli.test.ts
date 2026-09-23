import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function run(...args: string[]) {
  return Bun.spawnSync([process.execPath, "scripts/check-deployment-inventory.ts", ...args], {
    cwd: join(import.meta.dir, "../.."),
  });
}
function fixture(content: string) {
  const dir = mkdtempSync(join(tmpdir(), "brain-d0-test-"));
  dirs.push(dir);
  const path = join(dir, "inventory.json");
  writeFileSync(path, content);
  return path;
}
test("CLI template roundtrip blocks with exit 2 and no fabricated facts", () => {
  const template = run("--template");
  expect(template.exitCode).toBe(0);
  const checked = run(fixture(template.stdout.toString()));
  expect(checked.exitCode).toBe(2);
  expect(JSON.parse(checked.stdout.toString()).status).toBe("blocked");
});
test("malformed and oversized inputs fail without leaking content", () => {
  for (const value of ["PRIVATE_CONTENT", " ".repeat(128 * 1024 + 1)]) {
    const result = run(fixture(value));
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).not.toContain("PRIVATE_CONTENT");
    expect(result.stdout.length).toBe(0);
  }
});
test("CLI rejects missing files and extra arguments", () => {
  expect(run("--template", "extra").exitCode).toBe(1);
  expect(run("/nonexistent/brain-d0-input.json").exitCode).toBe(1);
});

test("FIFO input is rejected promptly rather than waiting for a writer", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-d0-fifo-"));
  dirs.push(dir);
  const fifo = join(dir, "input");
  execFileSync("mkfifo", [fifo]);
  const result = Bun.spawnSync([process.execPath, "scripts/check-deployment-inventory.ts", fifo], {
    cwd: join(import.meta.dir, "../.."),
    timeout: 5000,
  });
  expect(result.exitCode).toBe(1);
});
test("character device input is rejected without reading it", () => {
  const result = Bun.spawnSync(
    [process.execPath, "scripts/check-deployment-inventory.ts", "/dev/zero"],
    {
      cwd: join(import.meta.dir, "../.."),
      timeout: 5000,
    },
  );
  expect(result.exitCode).toBe(1);
});
test("complete synthetic CLI inventory exits zero without claiming authorization", () => {
  const input = JSON.parse(run("--template").stdout.toString());
  for (const key of Object.keys(input.facts)) {
    input.facts[key] = { value: "synthetic", evidence: "fixture:only" };
  }
  input.paHosting = "self_managed";
  input.colocationDecision = "same_host";
  const result = run(fixture(JSON.stringify(input)));
  expect(result.exitCode).toBe(0);
  const report = JSON.parse(result.stdout.toString());
  expect(report.productionAuthorized).toBe(false);
  expect(report.evidenceVerified).toBe(false);
});
test("valid JSON with invalid fields never echoes values", () => {
  const input = JSON.parse(run("--template").stdout.toString());
  input.paHosting = "PRIVATE_HOST";
  const result = run(fixture(JSON.stringify(input)));
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString() + result.stderr.toString()).not.toContain("PRIVATE_HOST");
});
test("invalid UTF-8 cannot be silently repaired by decoding", () => {
  const path = fixture("");
  writeFileSync(path, Buffer.from([0xff]));
  expect(run(path).exitCode).toBe(1);
});
test("distributed CLI template roundtrip uses v2 and does not demand PA migration", () => {
  const template = run("--distributed-template");
  expect(template.exitCode).toBe(0);
  const input = JSON.parse(template.stdout.toString());
  expect(input.schemaVersion).toBe("brain-deployment-inventory/2");
  const result = run(fixture(template.stdout.toString()));
  expect(result.exitCode).toBe(2);
  const report = JSON.parse(result.stdout.toString());
  expect(report.schemaVersion).toBe("brain-deployment-checklist-report/2");
  expect(report.blockers).not.toContain("pa_host_decision_required");
  for (const key of Object.keys(input.facts))
    input.facts[key] = { value: "synthetic", evidence: "fixture" };
  expect(run(fixture(JSON.stringify(input))).exitCode).toBe(0);
});
