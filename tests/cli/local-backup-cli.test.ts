import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runBackupCli } from "../../src/cli/brain-local-backup.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = temporaryDirectory("backup-cli-");
  roots.push(root);
  for (const dir of ["sources", "artifacts", "backups"])
    mkdirSync(path.join(root, dir), { mode: 0o700 });
  const store = new LocalConsoleStore({
    path: path.join(root, "brain.sqlite"),
    snapshots: path.join(root, "sources"),
  });
  store.close();
  const args = [
    "create",
    "--database",
    path.join(root, "brain.sqlite"),
    "--snapshots",
    path.join(root, "sources"),
    "--artifacts",
    path.join(root, "artifacts"),
    "--backup-root",
    path.join(root, "backups"),
    "--fault-domain",
    "internal_disk",
  ];
  return { root, args };
}
test("CLI subprocess create, verify, restore and retention emit safe JSON with stable exits", () => {
  const f = fixture();
  const run = (args: string[]) => {
    const child = Bun.spawnSync([process.execPath, "src/cli/brain-local-backup.ts", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.stderr.toString()).toBe("");
    return { exit: child.exitCode, json: JSON.parse(child.stdout.toString()) };
  };
  const before = readFileSync(path.join(f.root, "brain.sqlite"));
  const created = run([...f.args, "--keep", "2"]);
  expect(created.exit).toBe(0);
  expect(created.json.ok).toBe(true);
  expect(created.json.machine_failure_protected).toBe(false);
  expect(JSON.stringify(created.json)).not.toContain(f.root);
  const manifest = path.join(f.root, "backups", created.json.manifest);
  expect(run(["verify", "--manifest", manifest]).exit).toBe(0);
  const target = path.join(f.root, "restored");
  expect(run(["restore", "--manifest", manifest, "--target", target]).json.runtime_started).toBe(
    false,
  );
  expect(run(["restore", "--manifest", manifest, "--target", target])).toEqual({
    exit: 5,
    json: { ok: false, code: "target_not_empty" },
  });
  expect(readFileSync(path.join(f.root, "brain.sqlite"))).toEqual(before);
  writeFileSync(path.join(path.dirname(manifest), "extra"), "bad", { mode: 0o600 });
  expect(run(["verify", "--manifest", manifest])).toEqual({
    exit: 4,
    json: { ok: false, code: "integrity_mismatch" },
  });
});
test("CLI rejects unknown, missing, duplicate, positional, shell and ambiguous flags without echoing input", () => {
  const f = fixture();
  for (const args of [
    [],
    ["exec", "secret-command"],
    ["create"],
    ["verify", "--manifest"],
    ["verify", "--manifest", "/secret", "--manifest", "/other"],
    [...f.args, "--shell", "sensitive"],
    [...f.args, "--keep", "1"],
    [...f.args, "--keep", "2junk"],
    [...f.args, "positional"],
    ["verify", "--manifest=/private/secret"],
    ["restore", "--manifest", "/secret", "--target", "/tmp", "--database", "/other"],
  ]) {
    expect(runBackupCli(args)).toEqual({
      exitCode: 2,
      output: '{"ok":false,"code":"invalid_arguments"}',
    });
  }
  const result = runBackupCli(["verify", "--manifest", "relative-secret"]);
  expect(result.exitCode).toBe(3);
  expect(result.output).not.toContain("relative-secret");
});
