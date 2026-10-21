#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import path from "node:path";
import { ContentSeal } from "../security/content-seal.ts";
import { cmsEscrow, FileKeyStore } from "../security/key-store.ts";
import {
  buildSealedStore,
  destroyPlaintext,
  destroyTree,
  MigrationError,
  requirePhase,
  switchStores,
  verifySealedStore,
  writeJournal,
} from "../security/store-migration.ts";

// One-time migration of the plaintext store to the sealed store (spec 7.4). Operator-run with the
// service stopped and Brain hard-paused; every step is a separate, resumable command.
//   build   --runtime-root <abs> --keys-dir <abs> [--escrow-recipient <cert> --escrow-dir <abs>]
//   verify  --runtime-root <abs> --keys-dir <abs>
//   switch  --runtime-root <abs>
//   destroy --runtime-root <abs> [--also <path>]... [--scan <path>]...
const FLAGS = new Set(["--runtime-root", "--keys-dir", "--escrow-recipient", "--escrow-dir"]);
const REPEATED = new Set(["--also", "--scan"]);
export const SEAL_EXIT_CODES = { ok: 0, invalid_arguments: 2, refused: 3, unavailable: 4 } as const;

function parse(args: readonly string[]) {
  const command = args[0];
  if (!["build", "verify", "switch", "destroy", "discard"].includes(command ?? ""))
    throw new Error("invalid_arguments");
  const values = new Map<string, string>();
  const repeated = new Map<string, string[]>();
  for (let i = 1; i < args.length; i += 2) {
    const key = args[i] ?? "";
    const value = args[i + 1];
    if (!value || value.startsWith("--") || !path.isAbsolute(value))
      throw new Error("invalid_arguments");
    if (REPEATED.has(key)) repeated.set(key, [...(repeated.get(key) ?? []), value]);
    else if (FLAGS.has(key) && !values.has(key)) values.set(key, value);
    else throw new Error("invalid_arguments");
  }
  const root = values.get("--runtime-root");
  if (!root) throw new Error("invalid_arguments");
  return { command: command as string, root, values, repeated };
}
export function runSealMigration(args: readonly string[]): { exitCode: number; output: string } {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch {
    return {
      exitCode: SEAL_EXIT_CODES.invalid_arguments,
      output: JSON.stringify({ ok: false, error: "invalid_arguments" }),
    };
  }
  const { command, root, values, repeated } = parsed;
  const data = path.dirname(root);
  const toRoot = `${root}.v2`;
  const aside = `${root}.old-plaintext`;
  const journal = path.join(data, "seal-migration.json");
  try {
    const keysDir = values.get("--keys-dir");
    const escrowRecipient = values.get("--escrow-recipient");
    const escrowDir = values.get("--escrow-dir");
    const seal = () => {
      if (!keysDir) throw new Error("invalid_arguments");
      return new ContentSeal(
        new FileKeyStore({
          dir: keysDir,
          allowCreate: command === "build",
          ...(escrowDir ? { escrowDir } : {}),
          ...(escrowRecipient && escrowDir
            ? { escrow: cmsEscrow({ recipient: escrowRecipient, outDir: escrowDir }) }
            : {}),
        }),
      );
    };
    let result: object;
    if (command === "discard") {
      // A partial or rejected staged tree holds only sealed data: remove it and start over.
      requirePhase(journal, ["building", "built", "verified"]);
      result = { discarded: destroyTree(toRoot) };
      writeFileSync(journal, JSON.stringify({ phase: "discarded", at: new Date().toISOString() }), {
        mode: 0o600,
      });
    } else if (command === "build") {
      // A new build invalidates any earlier verification; a crash leaves the phase at "building".
      writeJournal(journal, "building");
      result = buildSealedStore({ fromRoot: root, toRoot, finalRoot: root, seal: seal() });
      writeJournal(journal, "built");
    } else if (command === "verify") {
      requirePhase(journal, ["built", "verified"]);
      result = verifySealedStore({ fromRoot: root, toRoot, finalRoot: root, seal: seal() });
      writeJournal(journal, "verified");
    } else if (command === "switch") {
      // Only a staged tree that passed `verify` may replace the live one (and later resume mid-way).
      requirePhase(journal, ["verified", "switching", "switched"]);
      writeJournal(journal, "switching");
      switchStores({ fromRoot: root, toRoot, asideRoot: aside });
      writeJournal(journal, "switched");
      result = { switched: true, aside };
    } else {
      requirePhase(journal, ["switched", "destroying", "destroyed"]);
      writeJournal(journal, "destroying");
      result = destroyPlaintext({
        asideRoot: aside,
        alsoDestroy: repeated.get("--also") ?? [],
        scanRoots: repeated.get("--scan") ?? [root],
        needleFile: path.join(data, "seal-migration.needles"),
      });
      writeJournal(journal, "destroyed");
    }
    return {
      exitCode: SEAL_EXIT_CODES.ok,
      output: JSON.stringify({ ok: true, command, ...result }),
    };
  } catch (error) {
    if (error instanceof MigrationError)
      return {
        exitCode: SEAL_EXIT_CODES.refused,
        output: JSON.stringify({ ok: false, error: error.code }),
      };
    const message =
      error instanceof Error && error.message === "invalid_arguments"
        ? "invalid_arguments"
        : "migration_failed";
    return {
      exitCode:
        message === "invalid_arguments"
          ? SEAL_EXIT_CODES.invalid_arguments
          : SEAL_EXIT_CODES.unavailable,
      output: JSON.stringify({ ok: false, error: message }),
    };
  }
}
if (import.meta.main) {
  const { exitCode, output } = runSealMigration(process.argv.slice(2));
  (exitCode === 0 ? console.log : console.error)(output);
  process.exitCode = exitCode;
}
