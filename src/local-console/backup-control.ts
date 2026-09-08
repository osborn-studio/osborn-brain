import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BackupError,
  type BackupErrorCode,
  type BackupManifest,
  createBackup,
  restoreBackup,
  verifyBackup,
} from "./backup.ts";
import { exactKeys, type LocalConsoleStore } from "./store.ts";

export type BackupTarget = "internal" | "independent";
export type BackupOperation = "create" | "verify" | "restore-candidate";
type State = "idle" | "running" | "succeeded" | "failed";
export const BACKUP_ERROR_CODES: readonly BackupErrorCode[] = [
  "invalid_arguments",
  "unsafe_path",
  "unsafe_file",
  "source_changed",
  "invalid_manifest",
  "integrity_mismatch",
  "invalid_sqlite",
  "incomplete_backup",
  "target_not_empty",
  "io_error",
];
export function backupErrorCode(error: unknown): BackupErrorCode {
  return error instanceof BackupError && BACKUP_ERROR_CODES.includes(error.code)
    ? error.code
    : "io_error";
}
export interface FixedBackupOptions {
  databasePath: string;
  store: LocalConsoleStore;
  snapshotRoot: string;
  artifactRoot: string;
  configFiles?: readonly string[];
  internalBackupRoot: string;
  /** Startup operator assertion of an independently provisioned fault location, as in T06a. */
  independentBackupRoot?: string;
  restoreCandidateRoot: string;
}
export interface BackupTargetStatus {
  configured: boolean;
  state: State;
  latest_backup_id: string | null;
  latest_backup_at: string | null;
  verified: boolean;
  completeness: "unknown" | "complete" | "incomplete";
  last_error: BackupErrorCode | null;
  machine_failure_protected: boolean;
}
export interface BackupStatus {
  internal: BackupTargetStatus;
  independent: BackupTargetStatus;
  recovery: { state: State; offline: true; last_error: BackupErrorCode | null };
}
const backupId = /^backup-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function targetStatus(configured: boolean): BackupTargetStatus {
  return {
    configured,
    state: "idle",
    latest_backup_id: null,
    latest_backup_at: null,
    verified: false,
    completeness: "unknown",
    last_error: null,
    machine_failure_protected: false,
  };
}
export function unconfiguredBackupStatus(): BackupStatus {
  return {
    internal: targetStatus(false),
    independent: targetStatus(false),
    recovery: { state: "idle", offline: true, last_error: null },
  };
}
type FixedPaths = Omit<FixedBackupOptions, "store" | "configFiles"> & { configFiles: string[] };
interface Work {
  paths: FixedPaths;
  target: BackupTarget;
  operation: BackupOperation;
  latestId: string | null;
}
function assertPaths(paths: FixedPaths) {
  const roots = [
    paths.databasePath,
    paths.snapshotRoot,
    paths.artifactRoot,
    paths.internalBackupRoot,
    paths.restoreCandidateRoot,
    ...paths.configFiles,
    ...(paths.independentBackupRoot !== undefined ? [paths.independentBackupRoot] : []),
  ];
  for (const root of roots) {
    if (
      typeof root !== "string" ||
      !path.isAbsolute(root) ||
      path.normalize(root) !== root ||
      root === "/" ||
      [...root].some(
        (character) =>
          character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 || character === "\\",
      )
    )
      throw new BackupError("unsafe_path");
    // Reject aliases at startup and again in the worker before every operation.
    let current = "";
    const parts = root.split("/").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      current += `/${parts[i]}`;
      try {
        const stat = lstatSync(current);
        if (stat.isSymbolicLink() || (i < parts.length - 1 && !stat.isDirectory()))
          throw new BackupError("unsafe_path");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && i === parts.length - 1) break;
        if (error instanceof BackupError) throw error;
        throw new BackupError("io_error");
      }
    }
  }
  for (let i = 0; i < roots.length; i++)
    for (const other of roots.slice(i + 1)) {
      const root = roots[i];
      if (!root) throw new BackupError("unsafe_path");
      if (root === other || root.startsWith(`${other}/`) || other.startsWith(`${root}/`))
        throw new BackupError("unsafe_path");
    }
}
function checked(manifest: BackupManifest, id: string, target: BackupTarget): BackupManifest {
  if (
    !backupId.test(id) ||
    manifest.backup_id !== id ||
    manifest.fault_domain !== (target === "internal" ? "internal_disk" : "independent_disk")
  )
    throw new BackupError("invalid_manifest");
  return manifest;
}
function runWork(work: Work) {
  const { paths, target, operation } = work;
  if (
    !["internal", "independent"].includes(target) ||
    !["create", "verify", "restore-candidate"].includes(operation) ||
    (work.latestId !== null && !backupId.test(work.latestId))
  )
    throw new BackupError("invalid_arguments");
  assertPaths(paths);
  const root = target === "internal" ? paths.internalBackupRoot : paths.independentBackupRoot;
  if (!root) throw new BackupError("invalid_arguments");
  if (operation === "create") {
    // T06a opens an existing read-only SQLite connection and serializes committed WAL pages.
    // The main thread verified that databasePath belongs to the supplied live store at startup.
    const result = createBackup({
      ...paths,
      backupRoot: root,
      faultDomain: target === "internal" ? "internal_disk" : "independent_disk",
    });
    return checked(result.manifest, path.basename(path.dirname(result.manifestPath)), target);
  }
  if (operation === "restore-candidate") {
    if (!work.latestId || !backupId.test(work.latestId)) throw new BackupError("invalid_manifest");
    const manifestPath = path.join(root, work.latestId, "manifest.json");
    const manifest = checked(verifyBackup(manifestPath), work.latestId, target);
    if (!manifest.completeness.complete) throw new BackupError("incomplete_backup");
    return restoreBackup(manifestPath, paths.restoreCandidateRoot).manifest;
  }
  // Never silently fall back past an invalid recognized backup. Unknown names are not inputs.
  const candidates = readdirSync(root)
    .filter((name) => backupId.test(name))
    .map((name) => checked(verifyBackup(path.join(root, name, "manifest.json")), name, target));
  candidates.sort(
    (a, b) => b.captured_at.localeCompare(a.captured_at) || b.backup_id.localeCompare(a.backup_id),
  );
  return candidates[0] ?? null;
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== "__fixed-backup-worker")
      throw new BackupError("invalid_arguments");
    const input = await Bun.stdin.bytes();
    if (input.byteLength > 64 * 1024) throw new BackupError("invalid_arguments");
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input)) as {
      kind?: unknown;
      work?: unknown;
    };
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Object.keys(parsed).sort().join() !== "kind,work" ||
      parsed.kind !== "fixed-backup"
    )
      throw new BackupError("invalid_arguments");
    console.log(JSON.stringify({ manifest: runWork(parsed.work as Work) }));
  } catch (error) {
    console.log(JSON.stringify({ error: backupErrorCode(error) }));
    process.exitCode = 1;
  }
}

/** Fixed startup capability. No request can change paths, retention, manifests or fault domains. */
export class FixedBackupControl {
  readonly #paths: FixedPaths;
  readonly #status: BackupStatus;
  #working: Promise<void> | null = null;
  #discovery: Promise<void> | null = null;
  #aborted = false;
  #child: { kill(signal?: number): unknown } | null = null;
  constructor(options: FixedBackupOptions) {
    const { store, ...paths } = options;
    this.#paths = { ...paths, configFiles: [...(options.configFiles ?? [])] };
    if (this.#paths.configFiles.length > 1) throw new BackupError("invalid_arguments");
    assertPaths(this.#paths);
    try {
      store.serializeForBackup(options.databasePath);
    } catch {
      throw new BackupError("invalid_arguments");
    }
    this.#status = {
      internal: targetStatus(true),
      independent: targetStatus(Boolean(paths.independentBackupRoot)),
      recovery: { state: "idle", offline: true, last_error: null },
    };
  }
  status(): BackupStatus {
    return structuredClone(this.#status);
  }
  execute(target: BackupTarget, operation: BackupOperation, body: unknown): BackupStatus {
    exactKeys(body, []);
    if (
      !["internal", "independent"].includes(target) ||
      !["create", "verify", "restore-candidate"].includes(operation)
    )
      throw new Error("invalid_input");
    if (this.#working || this.#discovery || this.#aborted) throw new Error("control_busy");
    return this.#execute(target, operation);
  }
  /** Startup-only read/verify pass. Never creates a backup or restores business data. */
  rediscover(): void {
    if (this.#working || this.#discovery || this.#aborted) throw new Error("control_busy");
    this.#discovery = (async () => {
      for (const target of ["internal", "independent"] as const) {
        if (this.#aborted) break;
        if (!this.#status[target].configured) continue;
        this.#execute(target, "verify");
        await this.#working;
      }
    })().finally(() => {
      this.#discovery = null;
    });
  }
  #execute(target: BackupTarget, operation: BackupOperation): BackupStatus {
    const status = this.#status[target];
    if (!status.configured) throw new Error("backup_unconfigured");
    if (
      operation === "restore-candidate" &&
      (!status.verified || status.completeness !== "complete")
    )
      throw new Error("backup_not_verified");
    const latestId = status.latest_backup_id;
    status.state = "running";
    status.last_error = null;
    if (operation !== "restore-candidate") {
      status.verified = false;
      status.machine_failure_protected = false;
    } else this.#status.recovery = { state: "running", offline: true, last_error: null };
    this.#working = (async () => {
      const finish = () => {
        try {
          if (operation === "verify" && result?.manifest === null) {
            Object.assign(status, targetStatus(true));
            return;
          }
          if (!result?.manifest) throw new BackupError(result?.error ?? "io_error");
          const manifest = checked(result.manifest, result.manifest.backup_id, target);
          Object.assign(status, {
            state: "succeeded",
            latest_backup_id: manifest.backup_id,
            latest_backup_at: manifest.captured_at,
            verified: true,
            completeness: manifest.completeness.complete ? "complete" : "incomplete",
            last_error: null,
            machine_failure_protected: target === "independent" && manifest.completeness.complete,
          });
          if (operation === "restore-candidate")
            this.#status.recovery = { state: "succeeded", offline: true, last_error: null };
        } catch (error) {
          const code = backupErrorCode(error);
          Object.assign(status, {
            state: "failed",
            last_error: code,
            verified: false,
            machine_failure_protected: false,
          });
          if (operation === "restore-candidate")
            this.#status.recovery = { state: "failed", offline: true, last_error: code };
        }
      };
      let result: { manifest?: BackupManifest | null; error?: BackupErrorCode } | undefined;
      try {
        const child = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            fileURLToPath(import.meta.url),
            "__fixed-backup-worker",
          ],
          {
            cwd: "/",
            env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
            stdin: Buffer.from(
              JSON.stringify({
                kind: "fixed-backup",
                work: { paths: this.#paths, target, operation, latestId } satisfies Work,
              }),
            ),
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        this.#child = child;
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).bytes(),
          new Response(child.stderr).bytes(),
          child.exited,
        ]);
        if (stdout.byteLength > 64 * 1024 * 1024 || stderr.byteLength || !stdout.byteLength)
          throw new Error();
        const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout));
        if (code !== 0 && !parsed?.error) throw new Error();
        result = parsed;
      } catch {
        result = { error: "io_error" };
      } finally {
        this.#child = null;
      }
      finish();
    })().finally(() => {
      this.#working = null;
    });
    return this.status();
  }
  async idle(): Promise<void> {
    await this.#discovery;
    await this.#working;
  }
  abort(): void {
    this.#aborted = true;
    // Used only after the runtime graceful window expires. The child owns an
    // unpublished staging directory, so forced exit cannot corrupt a verified backup.
    this.#child?.kill(9);
  }
}
