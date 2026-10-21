import { Database } from "bun:sqlite";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import schema from "../../config/local-backup-manifest.schema.json";
import release from "../../package.json";
import { hashBytes, type SourceSnapshot } from "../capture/local-source.ts";
import { isSealedFile, isSealedValue } from "../security/content-seal.ts";
import type { LocalConsoleStore } from "./store.ts";

export type FaultDomain = "internal_disk" | "independent_disk";
export type BackupErrorCode =
  | "invalid_arguments"
  | "unsafe_path"
  | "unsafe_file"
  | "source_changed"
  | "invalid_manifest"
  | "integrity_mismatch"
  | "invalid_sqlite"
  | "incomplete_backup"
  | "target_not_empty"
  | "io_error";
export class BackupError extends Error {
  constructor(readonly code: BackupErrorCode) {
    super(code);
  }
}
function fail(code: BackupErrorCode): never {
  throw new BackupError(code);
}
function guarded<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof BackupError) throw error;
    return fail("io_error");
  }
}
export interface BackupEntry {
  path: string;
  kind: "file" | "directory";
  mode: number;
  byte_size: number;
  sha256: string | null;
}
export interface BackupManifest {
  manifest_version: 1 | 2;
  /** v2: sealed (per-user encrypted) records; payload hashes are over the ciphertext (spec 7.4). */
  cipher?: true;
  schema_version: 1;
  release_version: string;
  database_schema_version: number;
  backup_id: string;
  captured_at: string;
  fault_domain: FaultDomain;
  machine_failure_protected: boolean;
  completeness: { complete: boolean; missing_optional_roots: ("sources" | "artifacts")[] };
  config_version: 1;
  watermarks: {
    event_offset: number;
    job_updated_at: number;
    wiki_rowid: number;
    counts: Record<string, number>;
  };
  entries: BackupEntry[];
}
export interface BackupOptions {
  databasePath: string;
  store?: LocalConsoleStore;
  snapshotRoot: string;
  artifactRoot: string;
  /** The only supported config is local-console.json: schema_version, port, concurrency. */
  configFiles: readonly string[];
  backupRoot: string;
  faultDomain: FaultDomain;
}
const validate = new Ajv({ allErrors: true, strict: true }).compile<BackupManifest>(schema);
const tables = [
  "documents",
  "versions",
  "jobs",
  "attempts",
  "receipts",
  "results",
  "events",
  "owner_judgments",
  "wiki_revisions",
  "budget_batches",
  "budget_jobs",
  "budget_reservations",
  "budget_settlements",
  "processing_inputs",
  "control",
  "worker",
  "locators",
] as const;
const forbidden =
  /(^|[._-])(env|auth|credentials?|secrets?|tokens?|passwords?|providers?)([._-]|$)|(?:-wal|-shm)$|^\.(?:ssh|aws|claude|codex)$|^user-keys$|\.key(?:\.cms)?$/i;
function hasControl(value: string): boolean {
  return [...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
}
function relative(value: string): void {
  if (
    typeof value !== "string" ||
    value.length > 1024 ||
    value !== value.normalize("NFC") ||
    !value.isWellFormed() ||
    value
      .split("/")
      .some(
        (p) => !p || p === "." || p === ".." || /[\\:]/.test(p) || hasControl(p) || /[. ]$/.test(p),
      )
  )
    fail("unsafe_path");
}
function absolute(value: string): void {
  if (
    typeof value !== "string" ||
    !path.isAbsolute(value) ||
    path.normalize(value) !== value ||
    value === "/" ||
    hasControl(value)
  )
    fail("unsafe_path");
}
/** Inspect every ancestor; no realpath call that silently accepts a symlink. */
function inspect(value: string, missing = false): Stats | null {
  absolute(value);
  const parts = value.split("/").filter(Boolean);
  let current = "";
  for (let index = 0; index < parts.length; index++) {
    current += `/${parts[index]}`;
    let stat: Stats;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (
        missing &&
        index === parts.length - 1 &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
      )
        return null;
      throw error;
    }
    if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory()))
      fail("unsafe_path");
    if (index === parts.length - 1) return stat;
  }
  return fail("unsafe_path");
}
function directory(value: string, privateMode = false): void {
  const stat = inspect(value);
  if (!stat?.isDirectory() || (privateMode && (stat.mode & 0o7777) !== 0o700)) fail("unsafe_file");
}
function readSafe(file: string, limit = 512 * 1024 * 1024): Buffer {
  const named = inspect(file);
  if (!named?.isFile() || named.nlink !== 1 || named.size > limit) fail("unsafe_file");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.ino !== named.ino ||
      before.dev !== named.dev ||
      before.size > limit
    )
      fail("unsafe_file");
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    const final = inspect(file);
    if (
      !final ||
      final.ino !== before.ino ||
      final.dev !== before.dev ||
      before.size !== bytes.length ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      before.mode !== after.mode ||
      after.nlink !== 1
    )
      fail("source_changed");
    return bytes;
  } finally {
    closeSync(fd);
  }
}
function syncDir(dir: string): void {
  directory(dir);
  const fd = openSync(dir, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } catch (error) {
    if (!["EINVAL", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally {
    closeSync(fd);
  }
}
function writeNew(file: string, bytes: Buffer): void {
  directory(path.dirname(file), true);
  const fd = openSync(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDir(path.dirname(file));
}
function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}
function config(bytes: Buffer): void {
  try {
    const value = JSON.parse(bytes.toString("utf8"));
    if (
      !value ||
      Array.isArray(value) ||
      value.schema_version !== 1 ||
      Object.keys(value).some((k) => !["schema_version", "port", "concurrency"].includes(k)) ||
      (value.port !== undefined &&
        (!Number.isInteger(value.port) || value.port < 1024 || value.port > 65535)) ||
      (value.concurrency !== undefined && value.concurrency !== 1)
    )
      fail("unsafe_file");
  } catch {
    fail("unsafe_file");
  }
}
function portableImage(bytes: Buffer): Buffer {
  if (
    bytes.length < 100 ||
    bytes.subarray(0, 16).toString() !== "SQLite format 3\0" ||
    ![1, 2].includes(bytes[18] ?? 0) ||
    ![1, 2].includes(bytes[19] ?? 0)
  )
    fail("invalid_sqlite");
  // sqlite3_serialize includes WAL pages but retains WAL header flags. A standalone
  // image must use rollback-journal flags; no logical rows or live pages are edited.
  const copy = Buffer.from(bytes);
  copy[18] = 1;
  copy[19] = 1;
  return copy;
}
/**
 * Sealed snapshot rows cannot be opened without keys, so they are tied to their files through the
 * plaintext manifests: for every raw hash the number of sealed rows equals the number of manifests,
 * and each raw file is a sealed file (ciphertext, hash taken over the ciphertext) at least as long as
 * the plaintext it protects.
 */
function sealedSources(
  rows: { raw_sha256: string }[],
  indexed: Map<string, BackupEntry>,
  root: string | undefined,
) {
  if (!root) return;
  const base = root.endsWith("/sources") ? root : path.join(root, "sources");
  const manifests = new Map<string, { id: string; byte_length: number }[]>();
  for (const id of readdirSync(base)) {
    const manifestPath = path.join(base, id, "snapshot", "manifest.json");
    let manifest: SourceSnapshot;
    try {
      manifest = JSON.parse(readSafe(manifestPath, 65536).toString("utf8")) as SourceSnapshot;
    } catch {
      continue;
    }
    manifests.set(manifest.raw_sha256, [
      ...(manifests.get(manifest.raw_sha256) ?? []),
      { id, byte_length: manifest.byte_length },
    ]);
  }
  const wanted = new Map<string, number>();
  for (const row of rows) wanted.set(row.raw_sha256, (wanted.get(row.raw_sha256) ?? 0) + 1);
  for (const [sha, count] of wanted) {
    // A plaintext snapshot with identical bytes (another source) shares the hash: only the sealed
    // files are matched against the sealed rows.
    const sealed = (manifests.get(sha) ?? []).filter(({ id }) => {
      try {
        return isSealedFile(readSafe(path.join(base, id, "snapshot", "raw")).subarray(0, 16));
      } catch {
        return false;
      }
    });
    if (sealed.length < count) fail("incomplete_backup");
    for (const { id, byte_length } of sealed) {
      const entry = indexed.get(`sources/${id}/snapshot/raw`);
      if (
        entry?.kind !== "file" ||
        entry.byte_size <= byte_length ||
        !indexed.has(`sources/${id}/snapshot/manifest.json`)
      )
        fail("incomplete_backup");
    }
  }
}
function databaseInfo(
  bytes: Buffer,
  entries?: BackupEntry[],
  snapshotRoot?: string,
  payloadRoot?: string,
) {
  let db: Database | undefined;
  try {
    db = Database.deserialize(portableImage(bytes), { readonly: true });
    if (
      JSON.stringify(db.query("PRAGMA integrity_check").all()) !== '[{"integrity_check":"ok"}]' ||
      db.query("PRAGMA foreign_key_check").all().length
    )
      fail("invalid_sqlite");
    const application = db.query<{ application_id: number }, []>("PRAGMA application_id").get();
    const version = db
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get()?.user_version;
    if (application?.application_id !== 1329744972 || (version !== 3 && version !== 4))
      fail("invalid_sqlite");
    const counts: Record<string, number> = {};
    // Old recovery points remain v3 images; validation never opens a migrating Store.
    for (const table of version === 4 ? [...tables, "inbox_entries"] : tables) {
      const row = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get();
      if (!row) fail("invalid_sqlite");
      counts[table] = row.n;
    }
    const maximum = (sql: string) => {
      if (!db) fail("invalid_sqlite");
      const row = db.query<{ n: number }, []>(sql).get();
      if (!row) fail("invalid_sqlite");
      return row.n;
    };
    const watermarks = {
      event_offset: maximum("SELECT coalesce(max(offset),0) AS n FROM events"),
      job_updated_at: maximum("SELECT coalesce(max(updated_at),0) AS n FROM jobs"),
      wiki_rowid: maximum("SELECT coalesce(max(rowid),0) AS n FROM wiki_revisions"),
      counts,
    };
    // Sealed (per-user encrypted) records make this a v2, cipher backup (spec 7.4).
    const cipher = db
      .query<{ snapshot_json: string }, []>("SELECT snapshot_json FROM versions")
      .all()
      .some((row) => isSealedValue(row.snapshot_json));
    if (entries) {
      const indexed = new Map(entries.map((e) => [e.path, e]));
      const sealedRows: { raw_sha256: string }[] = [];
      for (const row of db
        .query<{ snapshot_json: string; raw_sha256: string }, []>(
          "SELECT snapshot_json, raw_sha256 FROM versions",
        )
        .all()) {
        if (isSealedValue(row.snapshot_json)) {
          sealedRows.push(row);
          continue;
        }
        const snapshot = JSON.parse(row.snapshot_json) as SourceSnapshot;
        absolute(snapshot.raw_path);
        const subpath = snapshot.raw_path.split("/").slice(-3).join("/");
        if (
          !/^[a-f0-9-]{36}\/snapshot\/raw$/.test(subpath) ||
          (snapshotRoot && snapshot.raw_path !== path.join(snapshotRoot, subpath))
        )
          fail("incomplete_backup");
        const entry = indexed.get(`sources/${subpath}`);
        if (
          entry?.kind !== "file" ||
          entry.sha256 !== row.raw_sha256 ||
          entry.sha256 !== snapshot.raw_sha256 ||
          entry.byte_size !== snapshot.byte_length ||
          !indexed.has(`sources/${path.posix.dirname(subpath)}/manifest.json`)
        )
          fail("incomplete_backup");
        if (payloadRoot) {
          const saved = JSON.parse(
            readSafe(
              path.join(payloadRoot, "sources", path.posix.dirname(subpath), "manifest.json"),
              65536,
            ).toString("utf8"),
          );
          if (JSON.stringify(saved) !== row.snapshot_json) fail("incomplete_backup");
        }
      }
      if (sealedRows.length) sealedSources(sealedRows, indexed, payloadRoot ?? snapshotRoot);
      for (const row of db
        .query<{ output: string }, []>(
          "SELECT r.output FROM results r JOIN jobs j USING(job_id) WHERE j.stage='commit_result' AND j.state='succeeded'",
        )
        .all()) {
        if (
          !/^art_[a-f0-9]{64}$/.test(row.output) ||
          !indexed.has(`artifacts/${row.output}/artifact.json`) ||
          !indexed.has(`artifacts/${row.output}/manifest.json`)
        )
          fail("incomplete_backup");
      }
    }
    return {
      database_schema_version: version,
      watermarks,
      ...(cipher ? { cipher: true as const } : {}),
    };
  } catch (error) {
    if (error instanceof BackupError) throw error;
    return fail("invalid_sqlite");
  } finally {
    db?.close();
  }
}
function inventory(root: string, privateMode: boolean): BackupEntry[] {
  directory(root, privateMode);
  const entries: BackupEntry[] = [];
  const seen = new Set<string>();
  function walk(dir: string, prefix: string) {
    for (const name of readdirSync(dir).sort()) {
      const rel = prefix ? `${prefix}/${name}` : name;
      relative(rel);
      const key = rel.toLowerCase();
      if (seen.has(key)) fail("unsafe_path");
      seen.add(key);
      const file = path.join(dir, name);
      const stat = inspect(file);
      if (!stat) fail("unsafe_file");
      if (!stat.isFile() && !stat.isDirectory()) fail("unsafe_file");
      const kind = stat.isDirectory() ? "directory" : "file";
      if (privateMode && (stat.mode & 0o7777) !== (kind === "directory" ? 0o700 : 0o600))
        fail("integrity_mismatch");
      const bytes = kind === "file" ? readSafe(file) : null;
      entries.push({
        path: rel,
        kind,
        mode: stat.mode & 0o7777,
        byte_size: bytes?.length ?? 0,
        sha256: bytes ? hashBytes(bytes) : null,
      });
      if (kind === "directory") walk(file, rel);
    }
  }
  walk(root, "");
  return entries;
}
function validateManifest(value: unknown): BackupManifest {
  if (!validate(value)) fail("invalid_manifest");
  if (
    Number.isNaN(Date.parse(value.captured_at)) ||
    new Date(value.captured_at).toISOString() !== value.captured_at ||
    value.machine_failure_protected !== (value.fault_domain === "independent_disk") ||
    value.completeness.complete !== (value.completeness.missing_optional_roots.length === 0)
  )
    fail("invalid_manifest");
  const seen = new Set<string>();
  const byPath = new Map(value.entries.map((e) => [e.path, e]));
  for (const entry of value.entries) {
    relative(entry.path);
    const parts = entry.path.split("/");
    if (
      parts.some((p) => forbidden.test(p)) ||
      seen.has(entry.path.toLowerCase()) ||
      (entry.path !== "brain.sqlite" &&
        !["sources", "artifacts", "config"].includes(parts[0] ?? ""))
    )
      fail("invalid_manifest");
    seen.add(entry.path.toLowerCase());
    if (
      parts[0] === "config" &&
      entry.path !== "config" &&
      entry.path !== "config/local-console.json"
    )
      fail("invalid_manifest");
    if (entry.path === "config/local-console.json" && entry.kind !== "file")
      fail("invalid_manifest");
    if (parts.length > 1 && byPath.get(path.posix.dirname(entry.path))?.kind !== "directory")
      fail("invalid_manifest");
  }
  if (byPath.get("brain.sqlite")?.kind !== "file" || byPath.get("config")?.kind !== "directory")
    fail("invalid_manifest");
  for (const root of ["sources", "artifacts"] as const) {
    if (
      value.completeness.missing_optional_roots.includes(root)
        ? byPath.has(root)
        : byPath.get(root)?.kind !== "directory"
    )
      fail("invalid_manifest");
  }
  return value;
}
export function verifyBackup(manifestPath: string): BackupManifest {
  return guarded(() => {
    absolute(manifestPath);
    if (path.basename(manifestPath) !== "manifest.json") fail("invalid_manifest");
    let parsed: unknown;
    try {
      parsed = JSON.parse(readSafe(manifestPath, 16 * 1024 * 1024).toString("utf8"));
    } catch (error) {
      if (error instanceof BackupError) throw error;
      return fail("invalid_manifest");
    }
    const manifest = validateManifest(parsed);
    const actual = inventory(path.dirname(manifestPath), true).filter(
      (e) => e.path !== "manifest.json",
    );
    const sort = (a: BackupEntry, b: BackupEntry) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    if (JSON.stringify(actual.sort(sort)) !== JSON.stringify([...manifest.entries].sort(sort)))
      fail("integrity_mismatch");
    const root = path.dirname(manifestPath);
    const info = databaseInfo(readSafe(path.join(root, "brain.sqlite")), actual, undefined, root);
    if (
      info.database_schema_version !== manifest.database_schema_version ||
      JSON.stringify(info.watermarks) !== JSON.stringify(manifest.watermarks) ||
      (info.cipher === true) !== (manifest.cipher === true) ||
      (manifest.manifest_version === 2) !== (manifest.cipher === true)
    )
      fail("integrity_mismatch");
    if (actual.some((e) => e.path === "config/local-console.json"))
      config(readSafe(path.join(root, "config/local-console.json"), 4096));
    return manifest;
  });
}
export function createBackup(options: BackupOptions): {
  manifestPath: string;
  manifest: BackupManifest;
} {
  return guarded(() => {
    if (
      !["internal_disk", "independent_disk"].includes(options.faultDomain) ||
      !Array.isArray(options.configFiles) ||
      options.configFiles.length > 1
    )
      fail("invalid_arguments");
    const roots = [
      options.databasePath,
      options.snapshotRoot,
      options.artifactRoot,
      options.backupRoot,
      ...options.configFiles,
    ];
    roots.forEach(absolute);
    for (let i = 0; i < roots.length; i++)
      for (let j = i + 1; j < roots.length; j++) {
        const left = roots[i];
        const right = roots[j];
        if (!left || !right) fail("unsafe_path");
        if (overlaps(left, right)) fail("unsafe_path");
      }
    const live = inspect(options.databasePath);
    if (!live?.isFile() || live.nlink !== 1) fail("unsafe_file");
    directory(options.backupRoot, true);
    const captured_at = new Date().toISOString();
    let bytes: Buffer;
    if (options.store) bytes = options.store.serializeForBackup(options.databasePath);
    else {
      // Read-only existing connection: never initialize, migrate, chmod, checkpoint or claim a worker.
      const connection = new Database(options.databasePath, { readonly: true });
      try {
        bytes = connection.serialize();
      } finally {
        connection.close();
      }
    }
    bytes = portableImage(bytes);
    const info = databaseInfo(bytes);
    const backup_id = `backup-${crypto.randomUUID()}`;
    const target = path.join(options.backupRoot, backup_id);
    const staging = mkdtempSync(path.join(options.backupRoot, ".backup-staging-"));
    try {
      directory(staging, true);
      writeNew(path.join(staging, "brain.sqlite"), bytes);
      const missing_optional_roots: ("sources" | "artifacts")[] = [];
      for (const [name, source] of [
        ["sources", options.snapshotRoot],
        ["artifacts", options.artifactRoot],
      ] as const) {
        if (!inspect(source, true)) {
          missing_optional_roots.push(name);
          continue;
        }
        const before = inventory(source, false);
        mkdirSync(path.join(staging, name), { mode: 0o700 });
        for (const entry of before) {
          if (entry.path.split("/").some((p) => forbidden.test(p))) fail("unsafe_file");
          const dest = path.join(staging, name, entry.path);
          if (entry.kind === "directory") mkdirSync(dest, { mode: 0o700 });
          else {
            const data = readSafe(path.join(source, entry.path));
            if (hashBytes(data) !== entry.sha256 || data.length !== entry.byte_size)
              fail("source_changed");
            writeNew(dest, data);
          }
        }
        if (JSON.stringify(before) !== JSON.stringify(inventory(source, false)))
          fail("source_changed");
      }
      mkdirSync(path.join(staging, "config"), { mode: 0o700 });
      for (const file of options.configFiles) {
        if (path.basename(file) !== "local-console.json") fail("unsafe_file");
        const data = readSafe(file, 4096);
        config(data);
        writeNew(path.join(staging, "config/local-console.json"), data);
      }
      const entries = inventory(staging, true);
      databaseInfo(bytes, entries, options.snapshotRoot);
      const manifest: BackupManifest = {
        manifest_version: info.cipher ? 2 : 1,
        schema_version: 1,
        release_version: release.version,
        ...info,
        backup_id,
        captured_at,
        fault_domain: options.faultDomain,
        machine_failure_protected: options.faultDomain === "independent_disk",
        completeness: { complete: missing_optional_roots.length === 0, missing_optional_roots },
        config_version: 1,
        entries,
      };
      writeNew(path.join(staging, "manifest.json"), Buffer.from(JSON.stringify(manifest)));
      verifyBackup(path.join(staging, "manifest.json"));
      for (const entry of entries.filter((e) => e.kind === "directory").reverse())
        syncDir(path.join(staging, entry.path));
      syncDir(staging);
      if (inspect(target, true)) fail("unsafe_path");
      renameSync(staging, target);
      syncDir(options.backupRoot);
      const manifestPath = path.join(target, "manifest.json");
      return { manifestPath, manifest: verifyBackup(manifestPath) };
    } finally {
      if (inspect(staging, true)) rmSync(staging, { recursive: true });
    }
  });
}
function emptyTarget(target: string) {
  const stat = inspect(target, true);
  if (stat && (!stat.isDirectory() || readdirSync(target).length !== 0)) fail("target_not_empty");
  return stat;
}
export function restoreBackup(
  manifestPath: string,
  target: string,
): { targetRoot: string; manifest: BackupManifest } {
  return guarded(() => {
    absolute(target);
    if (overlaps(path.dirname(manifestPath), target)) fail("unsafe_path");
    const original = emptyTarget(target);
    directory(path.dirname(target));
    const manifest = verifyBackup(manifestPath);
    const staging = mkdtempSync(path.join(path.dirname(target), ".restore-staging-"));
    try {
      directory(staging, true);
      for (const entry of [...manifest.entries].sort(
        (a, b) => a.path.split("/").length - b.path.split("/").length,
      )) {
        const dest = path.join(staging, entry.path);
        if (entry.kind === "directory") mkdirSync(dest, { mode: 0o700 });
        else writeNew(dest, readSafe(path.join(path.dirname(manifestPath), entry.path)));
      }
      writeNew(path.join(staging, "manifest.json"), Buffer.from(JSON.stringify(manifest)));
      verifyBackup(path.join(staging, "manifest.json"));
      // Revalidate the source as well as the completed restore before publishing.
      if (JSON.stringify(verifyBackup(manifestPath)) !== JSON.stringify(manifest))
        fail("source_changed");
      for (const entry of manifest.entries.filter((e) => e.kind === "directory").reverse())
        syncDir(path.join(staging, entry.path));
      syncDir(staging);
      const final = emptyTarget(target);
      if (
        original
          ? !final || final.ino !== original.ino || final.dev !== original.dev
          : final !== null
      )
        fail("target_not_empty");
      if (final) rmdirSync(target);
      renameSync(staging, target);
      syncDir(path.dirname(target));
      return { targetRoot: target, manifest };
    } finally {
      if (inspect(staging, true)) rmSync(staging, { recursive: true });
    }
  });
}
/** Conservative retention: only delete an older backup whose exact payload set is
 * still present in a newer verified backup. Unique recovery points always survive. */
export function pruneBackups(backupRoot: string, keep = 7) {
  return guarded(() => {
    if (!Number.isSafeInteger(keep) || keep < 2) fail("invalid_arguments");
    directory(backupRoot, true);
    const skipped: { name: string; reason: string }[] = [];
    const removed: string[] = [];
    const verified: { name: string; manifest: BackupManifest }[] = [];
    for (const name of readdirSync(backupRoot).sort()) {
      if (!/^backup-[a-f0-9-]{36}$/.test(name)) {
        skipped.push({ name: hashBytes(name), reason: "unrecognized" });
        continue;
      }
      try {
        const manifest = verifyBackup(path.join(backupRoot, name, "manifest.json"));
        if (manifest.backup_id !== name || !manifest.completeness.complete) throw new Error();
        verified.push({ name, manifest });
      } catch {
        skipped.push({ name, reason: "invalid_or_incomplete" });
      }
    }
    verified.sort(
      (a, b) =>
        b.manifest.captured_at.localeCompare(a.manifest.captured_at) ||
        b.name.localeCompare(a.name),
    );
    const protectedItems = verified.slice(0, keep);
    for (const item of verified.slice(keep)) {
      const signature = (m: BackupManifest) =>
        JSON.stringify([...m.entries].sort((a, b) => a.path.localeCompare(b.path)));
      const replacement = protectedItems.find(
        (other) =>
          signature(other.manifest) === signature(item.manifest) &&
          (item.manifest.fault_domain !== "independent_disk" ||
            other.manifest.fault_domain === "independent_disk"),
      );
      if (!replacement) {
        skipped.push({ name: item.name, reason: "unique" });
        continue;
      }
      try {
        const original = verifyBackup(path.join(backupRoot, item.name, "manifest.json"));
        const retained = verifyBackup(path.join(backupRoot, replacement.name, "manifest.json"));
        if (
          signature(original) !== signature(retained) ||
          signature(original) !== signature(item.manifest)
        )
          fail("source_changed");
      } catch {
        skipped.push({ name: item.name, reason: "changed" });
        continue;
      }
      // Delete exact inventoried paths only; never recursively erase an unexpected file.
      const dir = path.join(backupRoot, item.name);
      for (const entry of [...item.manifest.entries].sort(
        (a, b) => b.path.split("/").length - a.path.split("/").length,
      )) {
        const file = path.join(dir, entry.path);
        if (entry.kind === "directory") rmdirSync(file);
        else rmSync(file);
      }
      rmSync(path.join(dir, "manifest.json"));
      rmdirSync(dir);
      syncDir(backupRoot);
      removed.push(item.name);
    }
    for (const item of protectedItems) skipped.push({ name: item.name, reason: "retained" });
    return { removed, skipped };
  });
}
