import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runKeys } from "../../src/cli/brain-keys.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});

test("restore key import is refused without the deletion ledger and with malformed arguments", async () => {
  const root = temporaryDirectory("brain-keys-cli-");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const runtimeRoot = path.join(root, "state");
  mkdirSync(runtimeRoot);
  const config = path.join(root, "runtime.json");
  writeFileSync(
    config,
    JSON.stringify({ runtime_root: runtimeRoot, cloud_machine: { sealing: {} } }),
  );
  const keyFile = path.join(root, "k.bin");
  writeFileSync(keyFile, Buffer.alloc(32, 3));
  // No deletion-ledger.json under <data>/control: fail closed, nothing written.
  const refused = await runKeys(["import", A, "1", "--config", config, "--key-file", keyFile]);
  expect(refused.exitCode).toBe(4);
  expect(JSON.parse(refused.output).error).toBe("restore_ledger_unavailable");
  expect(await Bun.file(path.join(root, "user-keys", A, "1.key")).exists()).toBe(false);
  for (const bad of [
    [],
    ["import"],
    ["import", "nope", "1", "--config", config, "--key-file", keyFile],
    ["import", A, "0", "--config", config, "--key-file", keyFile],
    ["import", A, "1", "--config", "relative", "--key-file", keyFile],
  ])
    expect((await runKeys(bad)).exitCode).toBe(2);
});
