import { Database } from "bun:sqlite";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

const stateFiles = [
  "ledger.sqlite",
  "today-delivery.sqlite",
  "value-observations.json",
  "today-input.json",
] as const;
const sqliteFiles = new Set<string>(["ledger.sqlite", "today-delivery.sqlite"]);
const checksumPattern = /^sha256:[0-9a-f]{64}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const backupDirectoryPattern = /^\d{8}T\d{9}Z$/;

interface TodayStateBackupFile {
  readonly name: (typeof stateFiles)[number];
  readonly bytes: number;
  readonly checksum: string;
}

interface TodayStateBackupManifest {
  readonly schema_version: "osborn-brain-today-backup-v1";
  readonly captured_at: string;
  readonly files: readonly TodayStateBackupFile[];
}

export interface CreateTodayStateBackupOptions {
  readonly runtimeDirectory: string;
  readonly backupRoot: string;
  readonly retainCount?: number;
  readonly now?: () => string;
}

export interface TodayStateBackupRetentionResult {
  readonly retained: number;
  readonly pruned: number;
  readonly skipped: number;
}

export interface CreateTodayStateBackupResult {
  readonly state: "created";
  readonly manifestPath: string;
  readonly files: number;
  readonly verified: true;
  readonly retention: TodayStateBackupRetentionResult;
}

export interface VerifyTodayStateBackupResult {
  readonly valid: true;
  readonly capturedAt: string;
  readonly files: number;
}

export interface RestoreTodayStateBackupOptions {
  readonly manifestPath: string;
  readonly targetRuntimeDirectory: string;
}

export interface RestoreTodayStateBackupResult {
  readonly state: "restored";
  readonly files: number;
}

export type TodayStateBackupErrorCode =
  | "backup_tampered"
  | "invalid_backup_path"
  | "invalid_manifest"
  | "no_state"
  | "restore_target_not_empty"
  | "unsafe_state_file";

export class TodayStateBackupError extends Error {
  constructor(
    readonly code: TodayStateBackupErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TodayStateBackupError";
  }
}

export async function createTodayStateBackup(
  options: CreateTodayStateBackupOptions,
): Promise<CreateTodayStateBackupResult> {
  const runtimeDirectory = validateDirectoryPath(options.runtimeDirectory, "runtime");
  const backupRoot = validateDirectoryPath(options.backupRoot, "backup");
  await assertDirectory(runtimeDirectory);
  await mkdir(backupRoot, { recursive: true, mode: 0o700 });
  await assertDirectory(backupRoot);
  await chmod(backupRoot, 0o700);

  const capturedAt = normalizeNow((options.now ?? (() => new Date().toISOString()))());
  const available: (typeof stateFiles)[number][] = [];
  for (const name of stateFiles) {
    const sourcePath = path.join(runtimeDirectory, name);
    try {
      const metadata = await lstat(sourcePath);
      if (metadata.isSymbolicLink() || !metadata.isFile()) unsafeState();
      available.push(name);
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) continue;
      throw error;
    }
  }
  if (available.length === 0) {
    throw new TodayStateBackupError("no_state", "No C-09 state exists to back up.");
  }

  const directoryName = capturedAt.replaceAll(/[-:.]/g, "");
  const finalDirectory = path.join(backupRoot, directoryName);
  const stagingDirectory = path.join(backupRoot, `.staging-${crypto.randomUUID()}`);
  await mkdir(stagingDirectory, { mode: 0o700 });
  try {
    const files: TodayStateBackupFile[] = [];
    for (const name of available) {
      const sourcePath = path.join(runtimeDirectory, name);
      const destinationPath = path.join(stagingDirectory, name);
      if (sqliteFiles.has(name)) snapshotSqlite(sourcePath, destinationPath);
      else await copyRegularFile(sourcePath, destinationPath);
      await chmod(destinationPath, 0o600);
      files.push({
        name,
        bytes: (await lstat(destinationPath)).size,
        checksum: await checksumFile(destinationPath),
      });
    }
    const manifest: TodayStateBackupManifest = {
      schema_version: "osborn-brain-today-backup-v1",
      captured_at: capturedAt,
      files: files.sort((left, right) => left.name.localeCompare(right.name)),
    };
    await writeExclusive(
      path.join(stagingDirectory, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    await syncDirectory(stagingDirectory);
    await rename(stagingDirectory, finalDirectory);
    await syncDirectory(backupRoot);
    const manifestPath = path.join(finalDirectory, "manifest.json");
    await verifyTodayStateBackup(manifestPath);
    const retention = await enforceTodayStateBackupRetention({
      backupRoot,
      retainCount: options.retainCount ?? 30,
    });
    return {
      state: "created",
      manifestPath,
      files: files.length,
      verified: true,
      retention,
    };
  } catch (error) {
    await rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof TodayStateBackupError) throw error;
    throw new TodayStateBackupError(
      "invalid_backup_path",
      "C-09 state backup could not be committed safely.",
    );
  }
}

export async function enforceTodayStateBackupRetention(options: {
  readonly backupRoot: string;
  readonly retainCount: number;
}): Promise<TodayStateBackupRetentionResult> {
  const backupRoot = validateDirectoryPath(options.backupRoot, "backup");
  const retainCount = validateRetentionCount(options.retainCount);
  await assertDirectory(backupRoot);

  const verified: { readonly directory: string; readonly capturedAt: string }[] = [];
  let skipped = 0;
  for (const entry of await readdir(backupRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !backupDirectoryPattern.test(entry.name)) {
      skipped++;
      continue;
    }
    const directory = path.join(backupRoot, entry.name);
    try {
      const result = await verifyTodayStateBackup(path.join(directory, "manifest.json"));
      verified.push({ directory, capturedAt: result.capturedAt });
    } catch (error) {
      if (error instanceof TodayStateBackupError) {
        skipped++;
        continue;
      }
      throw error;
    }
  }

  verified.sort(
    (left, right) =>
      right.capturedAt.localeCompare(left.capturedAt) ||
      right.directory.localeCompare(left.directory),
  );
  let pruned = 0;
  for (const snapshot of verified.slice(retainCount)) {
    const metadata = await lstat(snapshot.directory).catch(() => null);
    if (!metadata || metadata.isSymbolicLink() || !metadata.isDirectory()) {
      skipped++;
      continue;
    }
    await rm(snapshot.directory, { recursive: true, force: false });
    pruned++;
  }
  if (pruned > 0) await syncDirectory(backupRoot);
  return {
    retained: Math.min(verified.length, retainCount),
    pruned,
    skipped,
  };
}

export async function verifyTodayStateBackup(
  manifestPathInput: string,
): Promise<VerifyTodayStateBackupResult> {
  const { manifest, directory } = await loadManifest(manifestPathInput);
  for (const file of manifest.files) {
    const filePath = path.join(directory, file.name);
    const metadata = await lstat(filePath).catch(() => null);
    if (
      !metadata ||
      metadata.isSymbolicLink() ||
      !metadata.isFile() ||
      metadata.size !== file.bytes ||
      (await checksumFile(filePath)) !== file.checksum
    ) {
      throw new TodayStateBackupError(
        "backup_tampered",
        "C-09 backup file size or checksum does not match its manifest.",
      );
    }
    if (sqliteFiles.has(file.name)) verifySqlite(filePath);
  }
  return { valid: true, capturedAt: manifest.captured_at, files: manifest.files.length };
}

export async function restoreTodayStateBackup(
  options: RestoreTodayStateBackupOptions,
): Promise<RestoreTodayStateBackupResult> {
  const verification = await verifyTodayStateBackup(options.manifestPath);
  const target = validateDirectoryPath(options.targetRuntimeDirectory, "restore target");
  try {
    await lstat(target);
    throw new TodayStateBackupError(
      "restore_target_not_empty",
      "Recovery target must not already exist; live state is never overwritten.",
    );
  } catch (error) {
    if (!isErrorCode(error, "ENOENT")) throw error;
  }
  const { manifest, directory } = await loadManifest(options.manifestPath);
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const staging = path.join(parent, `.restore-${crypto.randomUUID()}`);
  await mkdir(staging, { mode: 0o700 });
  try {
    for (const file of manifest.files) {
      await copyRegularFile(path.join(directory, file.name), path.join(staging, file.name));
    }
    await writeExclusive(
      path.join(staging, "backup-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    await syncDirectory(staging);
    await rename(staging, target);
    await syncDirectory(parent);
    return { state: "restored", files: verification.files };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function snapshotSqlite(sourcePath: string, destinationPath: string): void {
  const source = new Database(sourcePath, { readonly: true, strict: true });
  try {
    source.run("VACUUM INTO ?", [destinationPath]);
  } finally {
    source.close(false);
  }
}

function verifySqlite(filePath: string): void {
  const database = new Database(filePath, { readonly: true, strict: true });
  try {
    const row = database
      .query<{ readonly integrity_check: string }, []>("PRAGMA integrity_check")
      .get();
    if (row?.integrity_check !== "ok") {
      throw new TodayStateBackupError("backup_tampered", "Backup SQLite integrity check failed.");
    }
  } finally {
    database.close(false);
  }
}

async function loadManifest(manifestPathInput: string): Promise<{
  readonly manifest: TodayStateBackupManifest;
  readonly directory: string;
}> {
  const manifestPath = validateFilePath(manifestPathInput, "manifest");
  if (path.basename(manifestPath) !== "manifest.json") {
    throw new TodayStateBackupError("invalid_manifest", "Backup manifest must be manifest.json.");
  }
  const metadata = await lstat(manifestPath).catch(() => null);
  if (!metadata || metadata.isSymbolicLink() || !metadata.isFile() || metadata.size > 100_000) {
    throw new TodayStateBackupError(
      "invalid_manifest",
      "Backup manifest is unavailable or unsafe.",
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch {
    throw new TodayStateBackupError("invalid_manifest", "Backup manifest is invalid JSON.");
  }
  const manifest = validateManifest(value);
  return { manifest, directory: path.dirname(manifestPath) };
}

function validateManifest(value: unknown): TodayStateBackupManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidManifest();
  const candidate = value as Record<string, unknown>;
  if (
    Object.keys(candidate).sort().join(",") !== "captured_at,files,schema_version" ||
    candidate.schema_version !== "osborn-brain-today-backup-v1" ||
    typeof candidate.captured_at !== "string" ||
    !timestampPattern.test(candidate.captured_at) ||
    !Number.isFinite(Date.parse(candidate.captured_at)) ||
    !Array.isArray(candidate.files) ||
    candidate.files.length < 1 ||
    candidate.files.length > stateFiles.length
  ) {
    invalidManifest();
  }
  const allowed = new Set<string>(stateFiles);
  const names = new Set<string>();
  const files = candidate.files.map((item): TodayStateBackupFile => {
    if (!item || typeof item !== "object" || Array.isArray(item)) invalidManifest();
    const file = item as Record<string, unknown>;
    if (
      Object.keys(file).sort().join(",") !== "bytes,checksum,name" ||
      typeof file.name !== "string" ||
      !allowed.has(file.name) ||
      names.has(file.name) ||
      !Number.isSafeInteger(file.bytes) ||
      (file.bytes as number) < 1 ||
      typeof file.checksum !== "string" ||
      !checksumPattern.test(file.checksum)
    ) {
      invalidManifest();
    }
    names.add(file.name);
    return {
      name: file.name as TodayStateBackupFile["name"],
      bytes: file.bytes as number,
      checksum: file.checksum,
    };
  });
  return {
    schema_version: "osborn-brain-today-backup-v1",
    captured_at: new Date(candidate.captured_at).toISOString(),
    files,
  };
}

async function copyRegularFile(sourcePath: string, destinationPath: string): Promise<void> {
  const sourceMetadata = await lstat(sourcePath);
  if (sourceMetadata.isSymbolicLink() || !sourceMetadata.isFile()) unsafeState();
  const source = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  const destination = await open(
    destinationPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const openedMetadata = await source.stat();
    if (
      openedMetadata.dev !== sourceMetadata.dev ||
      openedMetadata.ino !== sourceMetadata.ino ||
      openedMetadata.size !== sourceMetadata.size
    ) {
      unsafeState();
    }
    await destination.writeFile(await source.readFile());
    await destination.sync();
  } finally {
    await Promise.all([source.close(), destination.close()]);
  }
}

async function writeExclusive(filePath: string, content: string): Promise<void> {
  const handle = await open(
    filePath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function checksumFile(filePath: string): Promise<string> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = new Bun.CryptoHasher("sha256");
    const buffer = new Uint8Array(await handle.readFile());
    hash.update(buffer);
    return `sha256:${hash.digest("hex")}`;
  } finally {
    await handle.close();
  }
}

async function syncDirectory(directoryPath: string): Promise<void> {
  const handle = await open(directoryPath, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function assertDirectory(directoryPath: string): Promise<void> {
  const metadata = await lstat(directoryPath).catch(() => null);
  if (!metadata || metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new TodayStateBackupError(
      "invalid_backup_path",
      "C-09 runtime and backup roots must be regular directories.",
    );
  }
}

function validateDirectoryPath(value: string, label: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value) || path.parse(value).root === value) {
    throw new TodayStateBackupError(
      "invalid_backup_path",
      `${label} directory must be absolute and non-root.`,
    );
  }
  return path.normalize(value);
}

function validateFilePath(value: string, label: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value) || path.parse(value).root === value) {
    throw new TodayStateBackupError(
      "invalid_backup_path",
      `${label} path must be absolute and non-root.`,
    );
  }
  return path.normalize(value);
}

function normalizeNow(value: string): string {
  if (!timestampPattern.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new TodayStateBackupError("invalid_backup_path", "Backup clock is invalid.");
  }
  return new Date(value).toISOString();
}

function validateRetentionCount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 2 || value > 365) {
    throw new TodayStateBackupError(
      "invalid_backup_path",
      "Backup retention must preserve between 2 and 365 verified snapshots.",
    );
  }
  return value;
}

function invalidManifest(): never {
  throw new TodayStateBackupError("invalid_manifest", "Backup manifest contract is invalid.");
}

function unsafeState(): never {
  throw new TodayStateBackupError(
    "unsafe_state_file",
    "C-09 state files must be regular files and may not be symlinks.",
  );
}

function isErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}
