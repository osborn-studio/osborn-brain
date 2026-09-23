import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logicalCpuCount, probeHost } from "../../src/deployment/host-probe.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function directory() {
  const dir = mkdtempSync(join(tmpdir(), "brain-host-probe-"));
  dirs.push(dir);
  return dir;
}
test("probe measures local host and selected filesystem without claiming readiness", () => {
  const dir = directory();
  const report = probeHost(dir);
  expect(report.schemaVersion).toBe("brain-host-observation/1");
  expect(report.scope).toBe("executing_host_only");
  expect(report.productionAuthorized).toBe(false);
  expect(report.cloudIdentityVerified).toBe(false);
  expect(report.memory.totalBytes).toMatch(/^\d+$/);
  expect(report.cpu.logicalCount === null || report.cpu.logicalCount > 0).toBe(true);
  expect(BigInt(report.filesystem.totalBytes)).toBeGreaterThan(0n);
  expect(BigInt(report.filesystem.availableBytes)).toBeGreaterThanOrEqual(0n);
  expect(Number.isNaN(Date.parse(report.observedAt))).toBe(false);
  expect(report.unmeasured).toContain("service_quotas");
  expect(readdirSync(dir)).toEqual([]);
});
test("probe rejects relative, absent, or file paths without creating directories", () => {
  const dir = directory();
  const file = join(dir, "file");
  writeFileSync(file, "private content");
  for (const path of [".", join(dir, "absent"), file]) expect(() => probeHost(path)).toThrow();
  expect(readdirSync(dir)).toEqual(["file"]);
});
test("CLI needs explicit filesystem path and returns sanitized failures", () => {
  for (const args of [
    [],
    ["--path", "/PRIVATE_MISSING_PATH"],
    ["--path", "."],
    ["--path", directory(), "extra"],
  ]) {
    const result = Bun.spawnSync([process.execPath, "scripts/probe-deployment-host.ts", ...args], {
      cwd: join(import.meta.dir, "../.."),
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.length).toBe(0);
    expect(result.stderr.toString()).not.toContain("PRIVATE_MISSING_PATH");
  }
});

test("unavailable CPU inventory is unknown instead of zero", () => {
  expect(logicalCpuCount([])).toBeNull();
  expect(logicalCpuCount([{}, {}])).toBe(2);
});

test("CLI reports the resolved directory without following its contents", () => {
  const dir = directory();
  const link = join(dir, "link");
  symlinkSync(dir, link);
  const result = Bun.spawnSync(
    [process.execPath, "scripts/probe-deployment-host.ts", "--path", link],
    { cwd: join(import.meta.dir, "../..") },
  );
  expect(result.exitCode).toBe(0);
  expect(result.stderr.length).toBe(0);
  const report = JSON.parse(result.stdout.toString());
  expect(report.filesystem.requestedPath).toBe(link);
  expect(report.filesystem.resolvedPath).not.toBe(link);
  expect(report.productionAuthorized).toBe(false);
});
