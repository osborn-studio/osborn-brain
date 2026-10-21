import path from "node:path";

/** Fixed locations of the sealing machinery, derived from the runtime root (spec 7.4). */
export interface SealingPaths {
  /** `/var/lib/osborn-brain` */
  data: string;
  keysDir: string;
  eraseDir: string;
  tombstoneLog: string;
  intakeDir: string;
  fenceSocket: string;
  /** `/etc/osborn-brain` */
  etc: string;
  restoreSession: string;
  recipientCert: string;
  ledgerConfig: string;
  /** `/var/backups/osborn-brain` */
  backup: string;
  /** Escrow copies of the user keys, encrypted for the owner's certificate; pulled by the Mac. */
  escrowKeysDir: string;
  escrowSpool: string;
}
export function sealingPaths(
  runtimeRoot: string,
  options: { etc_dir?: string; backup_dir?: string } = {},
): SealingPaths {
  const data = path.dirname(runtimeRoot);
  const etc = options.etc_dir ?? "/etc/osborn-brain";
  const backup = options.backup_dir ?? "/var/backups/osborn-brain";
  return {
    data,
    keysDir: path.join(data, "user-keys"),
    eraseDir: path.join(data, "erase-ops"),
    tombstoneLog: path.join(data, "tombstones.log"),
    intakeDir: path.join(runtimeRoot, "intake"),
    fenceSocket: path.join(data, "control", "fence.sock"),
    etc,
    restoreSession: path.join(etc, "restore-session.json"),
    recipientCert: path.join(etc, "backup-recipient.pem"),
    ledgerConfig: path.join(etc, "deletion-ledger.json"),
    backup,
    escrowKeysDir: path.join(backup, "user-keys"),
    escrowSpool: path.join(backup, "escrow-spool"),
  };
}
