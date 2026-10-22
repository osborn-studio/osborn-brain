#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { verifyWatermark, WatermarkError } from "../security/ledger-client.ts";
import { sealingPaths } from "../security/paths.ts";
import { openSealRuntime } from "../security/seal-runtime.ts";
import { readRestoreSession } from "../security/startup-guard.ts";
import { GENESIS } from "../security/tombstone-log.ts";

// After a restore (operator, with network, as the service user): check the deletion-ledger watermark
// and leave a proof the sandboxed service consumes at its next start (spec 7.4).
//   verify --config <runtime.json>
export async function runWatermark(
  args: readonly string[],
): Promise<{ exitCode: number; output: string }> {
  const config = args[args.indexOf("--config") + 1];
  if (args[0] !== "verify" || !config || !path.isAbsolute(config))
    return { exitCode: 2, output: JSON.stringify({ ok: false, error: "invalid_arguments" }) };
  try {
    const runtime = JSON.parse(readFileSync(config, "utf8"));
    const paths = sealingPaths(runtime.runtime_root);
    const sealed = openSealRuntime(paths, { allowCreate: false });
    const session = readRestoreSession(paths.restoreSession);
    if (!session)
      return { exitCode: 0, output: JSON.stringify({ ok: true, restore_session: false }) };
    if (!sealed.ledger)
      return {
        exitCode: 4,
        output: JSON.stringify({ ok: false, error: "restore_ledger_unavailable" }),
      };
    const result = verifyWatermark({
      log: sealed.tombstones,
      ledger: await sealed.ledger.chain(0),
      keyUsers: sealed.keys.users().filter((user) => sealed.keys.exists(user)),
      subject: (user) => (sealed.ledger as NonNullable<typeof sealed.ledger>).subject(user),
    });
    const head = sealed.tombstones.read().entries.at(-1)?.local_hash ?? GENESIS;
    writeFileSync(
      paths.watermarkProof,
      JSON.stringify({
        backup_id: session.backup_id,
        local_head: head,
        ledger_entries: result.ledger_entries,
        verified_at: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    return { exitCode: 0, output: JSON.stringify({ ok: true, ...result }) };
  } catch (error) {
    const code =
      error instanceof WatermarkError
        ? error.code
        : ((error as { code?: string }).code ?? "watermark_check_failed");
    return { exitCode: 3, output: JSON.stringify({ ok: false, error: code }) };
  }
}
if (import.meta.main) {
  const { exitCode, output } = await runWatermark(process.argv.slice(2));
  (exitCode === 0 ? console.log : console.error)(output);
  process.exitCode = exitCode;
}
