import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeTree } from "../../ops/local-console/files.ts";
import {
  buildRelease,
  PRODUCT_FILES,
  validateRelease,
  verifyFrozen,
} from "../../ops/local-console/release.ts";
import { CURATOR_FIXTURE_MANIFEST, CURATOR_FIXTURE_ROOT } from "../fixtures/curator-package.ts";

// Packaged-release tests for the P3-c CLIs (spec docs/deployment/PACKAGED-CLI-TESTS.md). Every command
// runs from the BUILT release tree (outside the checkout), never from src/.
const repository = realpathSync(path.join(import.meta.dir, "../.."));
const PACKAGED_CLIS = [
  "brain-seal-migrate",
  "brain-erase",
  "brain-keys",
  "brain-watermark",
  "brain-machine-budget",
] as const;
const UUID = "0b3f6f0e-3c1c-4d5e-8a52-3a1f2b9c7d11";
let base = "";
let release: { root: string; id: string };

beforeAll(async () => {
  base = mkdtempSync(path.join(realpathSync(tmpdir()), "osborn-packaged-cli-"));
  release = await buildRelease({
    source: repository,
    destination: `${base}/release`,
    curatorPackage: CURATOR_FIXTURE_ROOT,
    curatorManifest: CURATOR_FIXTURE_MANIFEST,
  });
});
afterAll(() => removeTree(base));

function digest(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        out[`${path.relative(root, full)}/`] = "dir";
        walk(full);
      } else
        out[path.relative(root, full)] = createHash("sha256")
          .update(readFileSync(full))
          .digest("hex");
    }
  };
  walk(root);
  return out;
}

/** Runs one CLI from the packaged tree in a throw-away sandbox and proves nothing else changed. */
async function run(cli: string, argsFor: string[] | ((data: string) => string[])) {
  const sandbox = mkdtempSync(`${base}/sandbox-`);
  const home = `${sandbox}/home`;
  const cwd = `${sandbox}/cwd`;
  const data = `${sandbox}/data`;
  for (const dir of [home, cwd, data]) mkdirSync(dir, { mode: 0o700 });
  const args = typeof argsFor === "function" ? argsFor(data) : argsFor;
  const watched = [release.root, sandbox];
  const before = watched.map(digest);
  const sourceBefore = digest(`${repository}/src/cli`);
  const proc = Bun.spawn([process.execPath, `${release.root}/src/cli/${cli}.ts`, ...args], {
    cwd,
    // Bun's own transpile cache would otherwise write under HOME; it is not CLI behaviour.
    env: { PATH: "/usr/bin:/bin", HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(watched.map(digest)).toEqual(before);
  expect(digest(`${repository}/src/cli`)).toEqual(sourceBefore);
  verifyFrozen(release.root);
  const text = (exitCode === 0 ? stdout : stderr).trim();
  return { exitCode, stdout, stderr, json: text ? JSON.parse(text) : undefined, sandbox, data };
}

test("release manifest lists every packaged CLI entry with its source hash", () => {
  const { manifest } = validateRelease(release.root, release.id);
  for (const cli of PACKAGED_CLIS) {
    const key = `src/cli/${cli}.ts`;
    expect(PRODUCT_FILES).toContain(key);
    expect(manifest.files[key]).toBe(
      createHash("sha256")
        .update(readFileSync(`${repository}/${key}`))
        .digest("hex"),
    );
    expect(manifest.files[key]).toBe(
      createHash("sha256")
        .update(readFileSync(`${release.root}/${key}`))
        .digest("hex"),
    );
  }
});

test("brain-policy-console is an operator-checkout console and is deliberately not packaged", () => {
  expect(PRODUCT_FILES).not.toContain("src/cli/brain-policy-console.ts");
  expect(PRODUCT_FILES.some((file) => file.startsWith("src/recommendation/"))).toBe(false);
  const { manifest } = validateRelease(release.root, release.id);
  expect(Object.keys(manifest.files).some((key) => key.includes("policy-console"))).toBe(false);
});

for (const cli of PACKAGED_CLIS) {
  test(`${cli}: --help is a clean invalid_arguments refusal from the packaged tree`, async () => {
    for (const args of [["--help"], []]) {
      const result = await run(cli, args);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.json).toEqual({ ok: false, error: "invalid_arguments" });
    }
  });
}

test("brain-seal-migrate switch without a migration journal is refused in order, writing nothing", async () => {
  const result = await run("brain-seal-migrate", (data) => [
    "switch",
    "--runtime-root",
    `${data}/missing/runtime`,
  ]);
  expect(result.exitCode).toBe(3);
  expect(result.json.ok).toBe(false);
  expect(result.json.error).toBe("migration_order");
});

test("brain-keys import with a missing runtime config fails closed (exit 4)", async () => {
  const result = await run("brain-keys", (data) => [
    "import",
    UUID,
    "1",
    "--config",
    `${data}/missing/runtime.json`,
    "--key-file",
    `${data}/missing/key.bin`,
  ]);
  expect(result.exitCode).toBe(4);
  expect(result.json.ok).toBe(false);
});

test("brain-keys import validates arguments before touching anything (exit 2)", async () => {
  const result = await run("brain-keys", [
    "import",
    "not a user",
    "0",
    "--config",
    "relative.json",
  ]);
  expect(result.exitCode).toBe(2);
});

test("brain-watermark verify against a missing config reports a clean failure (exit 3)", async () => {
  const result = await run("brain-watermark", (data) => [
    "verify",
    "--config",
    `${data}/missing/runtime.json`,
  ]);
  expect(result.exitCode).toBe(3);
  expect(result.json.ok).toBe(false);
});

test("brain-watermark verify with no restore session only creates the empty keys directory beside the runtime", async () => {
  const sandbox = mkdtempSync(`${base}/config-`);
  mkdirSync(`${sandbox}/runtime`, { mode: 0o700 });
  const config = `${sandbox}/runtime.json`;
  writeFileSync(config, JSON.stringify({ runtime_root: `${sandbox}/runtime` }), { mode: 0o600 });
  const before = digest(sandbox);
  const result = await run("brain-watermark", ["verify", "--config", config]);
  expect(result.exitCode).toBe(0);
  expect(result.json).toEqual({ ok: true, restore_session: false });
  // openSealRuntime(allowCreate:false) still mkdirs the key directory; pin that as the only effect.
  expect(digest(sandbox)).toEqual({ ...before, "user-keys/": "dir" });
});

test("brain-erase status against a missing config fails without side effects (exit 4)", async () => {
  const result = await run("brain-erase", (data) => [
    "status",
    "--config",
    `${data}/missing/runtime.json`,
  ]);
  expect(result.exitCode).toBe(4);
  expect(result.json.ok).toBe(false);
});

test("brain-machine-budget dry-run on a runtime with no database is unavailable (exit 4)", async () => {
  const sandbox = mkdtempSync(`${base}/budget-`);
  mkdirSync(`${sandbox}/runtime`, { mode: 0o700 });
  const budget = `${sandbox}/budget.json`;
  writeFileSync(budget, "{}", { mode: 0o600 });
  const before = digest(sandbox);
  const result = await run("brain-machine-budget", [
    "migrate",
    "--runtime-root",
    `${sandbox}/runtime`,
    "--from",
    "b-1",
    "--to",
    budget,
    "--carry",
    "zero",
    "--evidence",
    "e-1",
    "--dry-run",
  ]);
  expect(result.exitCode).toBe(4);
  expect(result.json).toEqual({ ok: false, error: "runtime_unavailable" });
  expect(digest(sandbox)).toEqual(before);
});
