import path from "node:path";

/**
 * Fixed locations of the sealing machinery, derived from the runtime root (spec 7.4). Everything the
 * sandboxed service reads or writes lives under /var/lib/osborn-brain (the only writable tree of
 * osborn-brain.service, no network): keys, escrow outbox and spool, erase operations, the control
 * socket, the restore session and the ledger credentials. Root-only places (/etc, /var/backups) are
 * reached only by the operator tools and the nightly export.
 */
export interface SealingPaths {
  /** `/var/lib/osborn-brain` */
  data: string;
  keysDir: string;
  eraseDir: string;
  tombstoneLog: string;
  intakeDir: string;
  /** `<data>/control`: fence socket, restore session, watermark proof, ledger config. */
  controlDir: string;
  fenceSocket: string;
  restoreSession: string;
  watermarkProof: string;
  ledgerConfig: string;
  /** `<data>/escrow`: encrypted key copies and the spool the Mac pull agent services over TAT. */
  escrowRoot: string;
  recipientCert: string;
  escrowKeysDir: string;
  escrowSpool: string;
}
export function sealingPaths(runtimeRoot: string): SealingPaths {
  const data = path.dirname(runtimeRoot);
  const control = path.join(data, "control");
  const escrow = path.join(data, "escrow");
  return {
    data,
    keysDir: path.join(data, "user-keys"),
    eraseDir: path.join(data, "erase-ops"),
    tombstoneLog: path.join(data, "tombstones.log"),
    intakeDir: path.join(runtimeRoot, "intake"),
    controlDir: control,
    fenceSocket: path.join(control, "fence.sock"),
    restoreSession: path.join(control, "restore-session.json"),
    watermarkProof: path.join(control, "watermark-proof.json"),
    ledgerConfig: path.join(control, "deletion-ledger.json"),
    escrowRoot: escrow,
    recipientCert: path.join(escrow, "backup-recipient.pem"),
    escrowKeysDir: path.join(escrow, "user-keys"),
    escrowSpool: path.join(escrow, "spool"),
  };
}
