import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dir, "../..");
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const parent = path.join(projectRoot, "runtime/test-tmp");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "provision-cli-"));
  directories.push(root);
  const vault = path.join(root, "vault");
  const runtime = path.join(root, "runtime");
  await mkdir(vault);
  const text = "# Generated project\n\nThe milestone is undecided.\n";
  await writeFile(path.join(vault, "project.md"), text);
  const batch = path.join(root, "catalog.json");
  await writeFile(
    batch,
    JSON.stringify({
      schemaVersion: "osborn-real-today-candidate-batch-v1",
      batchId: "generated-cli-test",
      cardBudget: 1,
      candidates: [
        {
          key: "generated-milestone",
          category: "gap",
          sourcePath: "project.md",
          sourceSha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
          title: "Decide the generated project's milestone",
          evidence: "The generated project note leaves its milestone undecided.",
        },
      ],
    }),
  );
  return { vault, runtime, batch };
}

async function run(args: string[]) {
  const child = Bun.spawn(
    [process.execPath, "scripts/provision-real-today-candidates.ts", ...args],
    { cwd: projectRoot, stdout: "pipe", stderr: "pipe" },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

describe("explicit private Today catalog input", () => {
  it("requires an absolute catalog before creating runtime data", async () => {
    const f = await fixture();
    const args = ["--vault-root", f.vault, "--runtime-dir", f.runtime];
    for (const extra of [[], ["--batch", "relative.json"]]) {
      const result = await run([...args, ...extra]);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("--batch <absolute-json> is required");
      expect(existsSync(f.runtime)).toBe(false);
    }
  });

  it("uses the supplied generated catalog and preserves retry idempotency", async () => {
    const f = await fixture();
    const args = ["--batch", f.batch, "--vault-root", f.vault, "--runtime-dir", f.runtime];
    const first = await run(args);
    const second = await run(args);
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ captured: 1, duplicates: 0 });
    expect(JSON.parse(second.stdout)).toMatchObject({ captured: 0, duplicates: 1 });
  });

  it("rejects a malformed catalog before runtime writes", async () => {
    const f = await fixture();
    await writeFile(f.batch, "{invalid");
    const result = await run([
      "--batch",
      f.batch,
      "--vault-root",
      f.vault,
      "--runtime-dir",
      f.runtime,
    ]);
    expect(result.code).not.toBe(0);
    expect(existsSync(f.runtime)).toBe(false);
  });
});
