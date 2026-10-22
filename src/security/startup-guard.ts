import { existsSync, readFileSync, unlinkSync } from "node:fs";
import type { EraseOp, EraseOpStore } from "./erase.ts";
import type { FileKeyStore } from "./key-store.ts";
import { type LedgerClient, verifyWatermark, WatermarkError } from "./ledger-client.ts";
import { GENESIS, type TombstoneLog } from "./tombstone-log.ts";

/**
 * Start-up checks of a sealed host (spec 7.4), in this order:
 *  1. unfinished erase ops: their tenants stay fenced (no claim, processing or replay) and are
 *     resumed by `brain-erase resume <op_id>` (also tried once by the runtime). A host with no key,
 *     no tombstone yet and an unfinished op is a normal recovery state, not an anomaly.
 *  2. only when `restore-session.json` exists (a restore just happened): the ledger watermark must
 *     hold; the file is removed once it does. Ordinary restarts never need the ledger.
 *  3. a tenant with sealed data and neither key nor tombstone nor erase op lost its key by accident:
 *     refuse to start (never mistaken for an erase).
 */
export class StartupError extends Error {
  constructor(
    readonly code:
      | "restore_watermark_required"
      | "restore_watermark_failed"
      | "restore_ledger_unavailable"
      | "user_key_missing",
    readonly detail?: string,
  ) {
    super(code);
  }
}
export interface RestoreSession {
  restored_at: string;
  backup_id: string;
}
export interface StartupContext {
  ops: EraseOpStore;
  keys: FileKeyStore;
  tombstones: TombstoneLog;
  /**
   * Only a process with network access passes the ledger (operator tools, tests). The sandboxed
   * service has none: it consumes the proof `brain-watermark verify` wrote after checking the ledger.
   */
  ledger?: LedgerClient | undefined;
  restoreSessionFile: string;
  /** `watermark-proof.json {backup_id, local_head, verified_at}` written by `brain-watermark verify`. */
  proofFile?: string | undefined;
  owners: string[];
  /** Does the store hold sealed data for the user? */
  hasData: (user: string) => boolean;
}
export interface StartupResult {
  pending: EraseOp[];
  fenced: string[];
  watermark: ReturnType<typeof verifyWatermark> | null;
}
export function readRestoreSession(file: string): RestoreSession | null {
  if (!existsSync(file)) return null;
  const value = JSON.parse(readFileSync(file, "utf8"));
  if (typeof value?.restored_at !== "string" || typeof value?.backup_id !== "string")
    throw new StartupError("restore_watermark_failed", "restore_session_invalid");
  return value;
}
/** The service-side half of the watermark: the proof must be for this restore and this very log. */
function consumeProof(ctx: StartupContext, session: RestoreSession): StartupResult["watermark"] {
  let proof: { backup_id?: unknown; local_head?: unknown; ledger_entries?: unknown } | null = null;
  try {
    if (ctx.proofFile && existsSync(ctx.proofFile))
      proof = JSON.parse(readFileSync(ctx.proofFile, "utf8"));
  } catch {
    proof = null;
  }
  if (!proof) throw new StartupError("restore_watermark_required");
  let local: ReturnType<TombstoneLog["read"]>;
  try {
    local = ctx.tombstones.read();
  } catch {
    throw new StartupError("restore_watermark_failed", "watermark_chain_broken");
  }
  const head = local.entries.at(-1)?.local_hash ?? GENESIS;
  if (proof.backup_id !== session.backup_id || proof.local_head !== head)
    throw new StartupError("restore_watermark_failed", "watermark_proof_stale");
  const erased = new Set([...ctx.tombstones.users(), ...ctx.ops.completedUsers()]);
  for (const user of ctx.keys.users())
    if (ctx.keys.exists(user) && erased.has(user))
      throw new StartupError("restore_watermark_failed", "watermark_erased_user_has_key");
  return { local_entries: local.entries.length, ledger_entries: Number(proof.ledger_entries ?? 0) };
}
export async function runStartupChecks(ctx: StartupContext): Promise<StartupResult> {
  // 1. erase ops first, before any watermark or key check.
  const pending = ctx.ops.incomplete();
  const fenced = [...new Set(pending.map((op) => op.user))];
  // 2. restore watermark, only after a restore.
  let watermark: StartupResult["watermark"] = null;
  const session = readRestoreSession(ctx.restoreSessionFile);
  if (session) {
    if (ctx.ledger) {
      let chain: Awaited<ReturnType<LedgerClient["chain"]>>;
      try {
        chain = await ctx.ledger.chain(0);
      } catch {
        throw new StartupError("restore_ledger_unavailable");
      }
      try {
        watermark = verifyWatermark({
          log: ctx.tombstones,
          ledger: chain,
          keyUsers: ctx.keys.users().filter((user) => ctx.keys.exists(user)),
          subject: (user) => (ctx.ledger as LedgerClient).subject(user),
        });
      } catch (error) {
        if (error instanceof WatermarkError)
          throw new StartupError("restore_watermark_failed", error.code);
        throw error;
      }
    } else {
      watermark = consumeProof(ctx, session);
      if (ctx.proofFile && existsSync(ctx.proofFile)) unlinkSync(ctx.proofFile);
    }
    unlinkSync(ctx.restoreSessionFile);
  }
  // 3. an unexplained missing key.
  const erased = new Set([...ctx.tombstones.users(), ...ctx.ops.completedUsers(), ...fenced]);
  for (const user of ctx.owners)
    if (!ctx.keys.exists(user) && !erased.has(user) && ctx.hasData(user))
      throw new StartupError("user_key_missing", user);
  return { pending, fenced, watermark };
}
