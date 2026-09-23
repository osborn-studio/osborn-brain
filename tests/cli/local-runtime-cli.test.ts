import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { parseRuntimeArguments } from "../../src/cli/brain-local-runtime.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cli = new URL("../../src/cli/brain-local-runtime.ts", import.meta.url).pathname;
test("CLI accepts only exact check/serve --config absolute-path grammar", () => {
  for (const args of [
    [],
    ["help"],
    ["check"],
    ["serve", "--config", "relative"],
    ["check", "--config", "/a", "--port", "1"],
    ["check", "--config=/a"],
    ["check", "--config", "/a", "--model", "secret"],
  ])
    expect(() => parseRuntimeArguments(args)).toThrow("invalid_arguments");
  expect(parseRuntimeArguments(["check", "--config", "/a"])).toEqual({
    command: "check",
    configPath: "/a",
  });
});
test("CLI failures return bounded redacted JSON without argv, paths, config secrets or stack", async () => {
  const root = temporaryDirectory("brain-runtime-cli-");
  try {
    const file = `${root}/private-credentials.json`;
    writeFileSync(
      file,
      JSON.stringify({ token: "synthetic-secret-never-print", prompt: "untrusted-private-text" }),
      { mode: 0o600 },
    );
    for (const args of [
      ["check", "--config", file],
      ["serve", "--config", file],
      ["serve", "--config", `${root}/missing`],
      ["check", "--config", file, "--token", "synthetic-secret-never-print"],
    ]) {
      const child = Bun.spawn([process.execPath, cli, ...args], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(JSON.parse(stderr)).toMatchObject({ ok: false });
      expect(stderr).not.toContain(root);
      expect(stderr).not.toContain("synthetic-secret");
      expect(stderr).not.toContain("untrusted-private-text");
      expect(stderr.length).toBeLessThan(100);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
