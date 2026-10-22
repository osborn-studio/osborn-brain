#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import path from "node:path";
import { USER_ID } from "../security/content-seal.ts";
import { sealingPaths } from "../security/paths.ts";
import { openSealRuntime } from "../security/seal-runtime.ts";

// Restore-time key import (spec 7.4), serialized with creation/escrow/erase by the operation lock.
//   import <user> <key_version> --config <runtime.json> --key-file <32 raw bytes, decrypted from the Mac escrow>
// Refused for a user with a tombstone, an erase op, or a subject in the deletion ledger.
export async function runKeys(
  args: readonly string[],
): Promise<{ exitCode: number; output: string }> {
  const [command, user, versionText, ...flags] = args;
  const value = (name: string) => flags[flags.indexOf(name) + 1];
  const config = value("--config");
  const keyFile = value("--key-file");
  const version = Number(versionText);
  if (
    command !== "import" ||
    !user ||
    !USER_ID.test(user) ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !config ||
    !path.isAbsolute(config) ||
    !keyFile ||
    !path.isAbsolute(keyFile)
  )
    return { exitCode: 2, output: JSON.stringify({ ok: false, error: "invalid_arguments" }) };
  try {
    const runtime = JSON.parse(readFileSync(config, "utf8"));
    const sealed = openSealRuntime(sealingPaths(runtime.runtime_root), { allowCreate: false });
    // The ledger is authoritative: a restored local log may be older than an erase. Without it the
    // import is refused (fail closed), exactly like the watermark check.
    if (!sealed.ledger)
      return {
        exitCode: 4,
        output: JSON.stringify({ ok: false, error: "restore_ledger_unavailable" }),
      };
    const subject = sealed.ledger.subject(user);
    const chain = await sealed.ledger.chain(0);
    if (chain.some((record) => record.subject === subject))
      return { exitCode: 3, output: JSON.stringify({ ok: false, error: "seal_user_erased" }) };
    sealed.keys.importKey(user, version, readFileSync(keyFile));
    return { exitCode: 0, output: JSON.stringify({ ok: true, user, key_version: version }) };
  } catch (error) {
    const code = (error as { code?: string }).code ?? "import_failed";
    return {
      exitCode: code === "seal_user_erased" ? 3 : 4,
      output: JSON.stringify({ ok: false, error: code }),
    };
  }
}
if (import.meta.main) {
  const { exitCode, output } = await runKeys(process.argv.slice(2));
  (exitCode === 0 ? console.log : console.error)(output);
  process.exitCode = exitCode;
}
