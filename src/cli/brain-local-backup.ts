import {
  BackupError,
  type BackupManifest,
  createBackup,
  type FaultDomain,
  pruneBackups,
  restoreBackup,
  verifyBackup,
} from "../local-console/backup.ts";

// No ambient environment defaults, provider process, service startup, or shell verbs.
const flags = {
  create: [
    "--database",
    "--snapshots",
    "--artifacts",
    "--backup-root",
    "--fault-domain",
    "--config",
    "--keep",
  ],
  verify: ["--manifest"],
  restore: ["--manifest", "--target"],
} as const;
const required = {
  create: ["--database", "--snapshots", "--artifacts", "--backup-root", "--fault-domain"],
  verify: ["--manifest"],
  restore: ["--manifest", "--target"],
} as const;
export const BACKUP_EXIT_CODES = {
  invalid_arguments: 2,
  unsafe_path: 3,
  unsafe_file: 3,
  source_changed: 4,
  invalid_manifest: 4,
  integrity_mismatch: 4,
  invalid_sqlite: 4,
  incomplete_backup: 4,
  target_not_empty: 5,
  io_error: 6,
} as const;
function summary(manifest: BackupManifest) {
  return {
    backup_id: manifest.backup_id,
    captured_at: manifest.captured_at,
    fault_domain: manifest.fault_domain,
    machine_failure_protected: manifest.machine_failure_protected,
    completeness: manifest.completeness,
    database_schema_version: manifest.database_schema_version,
    watermarks: manifest.watermarks,
  };
}
export function runBackupCli(args: readonly string[]): { exitCode: number; output: string } {
  try {
    const verb = args[0];
    if (verb !== "create" && verb !== "verify" && verb !== "restore")
      throw new BackupError("invalid_arguments");
    const values = new Map<string, string>();
    for (let i = 1; i < args.length; i += 2) {
      const key = args[i];
      const value = args[i + 1];
      if (
        !key ||
        !(flags[verb] as readonly string[]).includes(key) ||
        values.has(key) ||
        !value ||
        value.startsWith("--")
      )
        throw new BackupError("invalid_arguments");
      values.set(key, value);
    }
    if (required[verb].some((key) => !values.has(key))) throw new BackupError("invalid_arguments");
    const get = (key: string) => {
      const value = values.get(key);
      if (!value) throw new BackupError("invalid_arguments");
      return value;
    };
    let result: object;
    if (verb === "create") {
      const keepText = values.get("--keep");
      if (
        keepText !== undefined &&
        (!/^[0-9]+$/.test(keepText) ||
          !Number.isSafeInteger(Number(keepText)) ||
          Number(keepText) < 2)
      )
        throw new BackupError("invalid_arguments");
      const created = createBackup({
        databasePath: get("--database"),
        snapshotRoot: get("--snapshots"),
        artifactRoot: get("--artifacts"),
        backupRoot: get("--backup-root"),
        faultDomain: get("--fault-domain") as FaultDomain,
        configFiles: values.has("--config") ? [get("--config")] : [],
      });
      let retention: object = { removed: [], skipped: [], status: "not_requested" };
      if (keepText !== undefined) {
        try {
          retention = {
            ...pruneBackups(get("--backup-root"), Number(keepText)),
            status: "checked",
          };
        } catch (error) {
          retention = {
            status: "failed",
            code: error instanceof BackupError ? error.code : "io_error",
          };
        }
      }
      result = {
        ...summary(created.manifest),
        manifest: `${created.manifest.backup_id}/manifest.json`,
        retention,
      };
    } else if (verb === "verify") result = summary(verifyBackup(get("--manifest")));
    else
      result = {
        ...summary(restoreBackup(get("--manifest"), get("--target")).manifest),
        runtime_started: false,
      };
    return { exitCode: 0, output: JSON.stringify({ ok: true, operation: verb, ...result }) };
  } catch (error) {
    const code = error instanceof BackupError ? error.code : "io_error";
    return { exitCode: BACKUP_EXIT_CODES[code], output: JSON.stringify({ ok: false, code }) };
  }
}
if (import.meta.main) {
  const result = runBackupCli(process.argv.slice(2));
  console.log(result.output);
  process.exitCode = result.exitCode;
}
