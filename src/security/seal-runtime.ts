import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type { paMachineRequest } from "../cloud-machine/transport.ts";
import { ContentSeal, setActiveSeal } from "./content-seal.ts";
import { type EraseDeps, EraseOpStore, EraseRunner, type FenceResult } from "./erase.ts";
import { SpoolEscrow } from "./escrow-spool.ts";
import { cmsEscrow, FileKeyStore } from "./key-store.ts";
import { httpLedger, type LedgerClient, readLedgerConfig } from "./ledger-client.ts";
import type { SealingPaths } from "./paths.ts";
import { TombstoneLog } from "./tombstone-log.ts";

/** Everything a sealed host needs, built once from its fixed paths. */
export interface SealRuntime {
  paths: SealingPaths;
  keys: FileKeyStore;
  tombstones: TombstoneLog;
  ops: EraseOpStore;
  ledger: LedgerClient | undefined;
  seal: ContentSeal;
  /** Users who must never get a key: a tombstone, a finished erase or one in progress. */
  isErased: (user: string) => boolean;
  eraseRunner: (deps: {
    request: typeof paMachineRequest;
    fence: (user: string) => Promise<FenceResult>;
    waitMs?: number;
    checkpoint?: EraseDeps["checkpoint"];
  }) => EraseRunner;
}
export function openSealRuntime(
  paths: SealingPaths,
  options: { allowCreate: boolean; install?: boolean; ledger?: LedgerClient | undefined } = {
    allowCreate: false,
  },
): SealRuntime {
  const tombstones = new TombstoneLog(paths.tombstoneLog);
  const ops = new EraseOpStore(paths.eraseDir);
  const isErased = (user: string) =>
    tombstones.has(user) || ops.completedUsers().has(user) || ops.isErasing(user);
  const keys = new FileKeyStore({
    dir: paths.keysDir,
    allowCreate: options.allowCreate,
    isErased,
    escrowDir: paths.escrowKeysDir,
    ...(options.allowCreate
      ? { escrow: cmsEscrow({ recipient: paths.recipientCert, outDir: paths.escrowKeysDir }) }
      : {}),
  });
  const ledger =
    options.ledger ??
    (existsSync(paths.ledgerConfig) ? httpLedger(readLedgerConfig(paths.ledgerConfig)) : undefined);
  const seal = new ContentSeal(keys);
  if (options.install) setActiveSeal(seal);
  return {
    paths,
    keys,
    tombstones,
    ops,
    ledger,
    seal,
    isErased,
    eraseRunner({ request, fence, waitMs = 0, checkpoint }) {
      if (!ledger) throw new Error("ledger_unavailable");
      return new EraseRunner({
        ops,
        keys,
        tombstones,
        ledger,
        escrow: new SpoolEscrow(paths.escrowSpool, waitMs),
        certificatePem: readFileSync(paths.recipientCert, "utf8"),
        fence,
        request,
        ...(checkpoint ? { checkpoint } : {}),
        afterComplete: (op) => sweepIntake(paths.intakeDir, op.user),
      });
    },
  };
}
/**
 * No sealed intake file survives a restart; after one tenant's erase only that tenant's files go
 * (the header names the owner), so another tenant's in-flight task keeps its intake.
 */
export function sweepIntake(dir: string, user?: string) {
  if (!existsSync(dir)) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const file = `${dir}/${name}`;
    if (user !== undefined) {
      const owner = ContentSeal.fileHeader(readFileSync(file))?.user_id;
      if (owner !== undefined && owner !== user) continue;
    }
    rmSync(file, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}
export function ensureSealDirectories(paths: SealingPaths) {
  for (const dir of [
    paths.intakeDir,
    paths.eraseDir,
    paths.controlDir,
    paths.escrowKeysDir,
    ...["requests", "receipts", "ops", "acks"].map((name) => `${paths.escrowSpool}/${name}`),
  ])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
}
