import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { mkdir, open, realpath, rename, stat } from "node:fs/promises";
import path from "node:path";
import { activeSeal, isSealedFile, SealError, userOfSourceKey } from "../security/content-seal.ts";

export interface LocalSourceInput {
  readonly locator: string;
  readonly allowlist: readonly string[];
  readonly sourceKey: string;
  readonly snapshots: string;
  readonly sourceCompleteness?: "complete" | "partial" | "unknown";
  /** A scanner can bind its metadata inspection to these exact bytes. */
  readonly expectedRawSha256?: string;
  readonly maxBytes?: number;
  /** Fault injection at durable filesystem boundaries; never supplied by article content. */
  readonly checkpoint?: (point: "before_rename" | "after_rename") => void;
}

export interface SourceSnapshot {
  readonly source_key: string;
  readonly locator: string;
  readonly raw_path: string;
  readonly raw_sha256: string;
  readonly byte_length: number;
  readonly utf8: "valid" | "invalid";
  readonly acquired_at: string;
  readonly source_completeness: "complete" | "partial" | "unknown";
}

export interface SnapshotRecovery {
  readonly path: string;
  readonly kind: "interrupted_snapshot" | "orphan" | "registered" | "unavailable" | "conflict";
}

export function hashBytes(bytes: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function within(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function syncDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Requires an existing, private snapshot root. Never creates a source or runtime root. */
export async function snapshotLocalSource(
  input: LocalSourceInput,
  registered: readonly SourceSnapshot[] = [],
): Promise<SourceSnapshot> {
  if (!input.sourceKey.trim() || input.sourceKey.length > 256 || !path.isAbsolute(input.locator))
    throw new Error("invalid_source");
  if (
    (input.expectedRawSha256 !== undefined && !/^[a-f0-9]{64}$/.test(input.expectedRawSha256)) ||
    (input.maxBytes !== undefined && (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1))
  )
    throw new Error("invalid_source");
  const roots = await Promise.all(
    input.allowlist.map(async (root) => {
      if (!path.isAbsolute(root)) throw new Error("invalid_allowlist");
      const resolved = await realpath(root);
      if (!(await stat(resolved)).isDirectory()) throw new Error("invalid_allowlist");
      return resolved;
    }),
  );
  const locator = await realpath(input.locator);
  if (!roots.some((root) => within(root, locator))) throw new Error("source_not_allowed");
  const snapshots = await realpath(input.snapshots);
  if (
    !(await stat(snapshots)).isDirectory() ||
    roots.some((root) => root === snapshots || within(root, snapshots) || within(snapshots, root))
  )
    throw new Error("source_runtime_overlap");
  // Open read-only and reject a final-component symlink swapped after realpath.
  const handle = await open(
    locator,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let bytes: Buffer;
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error("source_not_file");
    if (input.maxBytes !== undefined && before.size > input.maxBytes)
      throw new Error("source_too_large");
    if ((await realpath(input.locator)) !== locator) throw new Error("source_changed");
    const named = await stat(locator);
    if (named.ino !== before.ino || named.dev !== before.dev) throw new Error("source_changed");
    if (input.maxBytes === undefined) bytes = await handle.readFile();
    else {
      // Bound the read even when another process grows the source after stat.
      const buffer = Buffer.alloc(input.maxBytes + 1);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (total > input.maxBytes) throw new Error("source_too_large");
      bytes = buffer.subarray(0, total);
    }
    const after = await handle.stat();
    const finalPath = await realpath(input.locator);
    const finalStat = await stat(finalPath);
    if (
      finalPath !== locator ||
      before.ino !== finalStat.ino ||
      before.dev !== finalStat.dev ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      bytes.length !== after.size
    )
      throw new Error("source_changed");
  } finally {
    await handle.close();
  }
  return writeSnapshot({ ...input, bytes, locator, snapshots }, registered);
}

/** Context binding a sealed raw snapshot file to its content identity (spec 7.4 AAD). */
export const snapshotSealContext = (rawSha256: string) => ({
  table: "file:snapshot_raw",
  row_id: rawSha256,
});

/**
 * The create-only publication of already-read bytes. `snapshotLocalSource` reads a file; the
 * encrypted intake path (spec 7.4) hands in memory-decrypted bytes and a virtual locator instead.
 */
export async function writeSnapshot(
  input: Omit<LocalSourceInput, "locator" | "allowlist" | "snapshots"> & {
    bytes: Buffer;
    locator: string;
    snapshots: string;
  },
  registered: readonly SourceSnapshot[] = [],
): Promise<SourceSnapshot> {
  const { bytes, locator, snapshots } = input;
  const rawHash = hashBytes(bytes);
  if (input.expectedRawSha256 !== undefined && rawHash !== input.expectedRawSha256)
    throw new Error("source_changed");
  const prior = registered.find(
    (snapshot) => snapshot.source_key === input.sourceKey && snapshot.raw_sha256 === rawHash,
  );
  if (prior) {
    verifySnapshot(snapshots, prior);
    // A rename adds a store alias; the published manifest keeps its acquisition locator.
    return prior;
  }
  const id = crypto.randomUUID();
  // mkdir is the create-only reservation. The final rename occurs inside this
  // exclusively owned namespace, so it cannot replace any earlier snapshot.
  const reservation = path.join(snapshots, id);
  await mkdir(reservation, { mode: 0o700 });
  syncDirectory(snapshots);
  const pending = path.join(reservation, "pending");
  const published = path.join(reservation, "snapshot");
  await mkdir(pending, { mode: 0o700 });
  let utf8: SourceSnapshot["utf8"] = "valid";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    utf8 = "invalid";
  }
  const snapshot: SourceSnapshot = {
    source_key: input.sourceKey,
    locator,
    raw_path: path.join(published, "raw"),
    raw_sha256: hashBytes(bytes),
    byte_length: bytes.length,
    utf8,
    acquired_at: new Date().toISOString(),
    source_completeness: input.sourceCompleteness ?? "unknown",
  };
  // With sealing active, a PA machine tenant's content never reaches disk in the clear.
  const owner = userOfSourceKey(input.sourceKey);
  const seal = activeSeal();
  const stored =
    owner && seal ? seal.sealFile(snapshotSealContext(snapshot.raw_sha256), owner, bytes) : bytes;
  for (const [name, content] of [
    ["raw", stored],
    ["manifest.json", JSON.stringify(snapshot)],
  ] as const) {
    const file = await open(path.join(pending, name), "wx", 0o600);
    try {
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
  }
  const written = readFileSync(path.join(pending, "raw"));
  const check = isSealedFile(written)
    ? activeSeal()?.openFile(snapshotSealContext(snapshot.raw_sha256), written)
    : written;
  if (!check || hashBytes(check) !== snapshot.raw_sha256) throw new Error("snapshot_hash_mismatch");
  syncDirectory(pending);
  syncDirectory(reservation);
  input.checkpoint?.("before_rename");
  await rename(pending, published);
  syncDirectory(reservation);
  input.checkpoint?.("after_rename");
  verifySnapshot(snapshots, snapshot);
  return snapshot;
}

/** Returns bytes only from a published, hash-verified snapshot, never pending files. */
export function verifySnapshot(root: string, snapshot: SourceSnapshot): Buffer {
  const resolvedRoot = realpathSync(root);
  const relative = path.relative(resolvedRoot, snapshot.raw_path);
  if (
    !/^[0-9a-f-]{36}\/snapshot\/raw$/.test(relative) ||
    !within(resolvedRoot, snapshot.raw_path) ||
    realpathSync(snapshot.raw_path) !== snapshot.raw_path
  )
    throw new Error("snapshot_not_published");
  const manifestPath = path.join(path.dirname(snapshot.raw_path), "manifest.json");
  if (realpathSync(manifestPath) !== manifestPath) throw new Error("snapshot_not_published");
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (JSON.stringify(manifest) !== JSON.stringify(snapshot))
    throw new Error("snapshot_manifest_mismatch");
  if (
    !/^[a-f0-9]{64}$/.test(snapshot.raw_sha256) ||
    !Number.isSafeInteger(snapshot.byte_length) ||
    snapshot.byte_length < 0 ||
    !["valid", "invalid"].includes(snapshot.utf8) ||
    !["complete", "partial", "unknown"].includes(snapshot.source_completeness) ||
    !Number.isFinite(Date.parse(snapshot.acquired_at)) ||
    !snapshot.source_key.trim()
  )
    throw new Error("invalid_snapshot");
  const fd = openSync(
    snapshot.raw_path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!fstatSync(fd).isFile()) throw new Error("snapshot_not_file");
    const stored = readFileSync(fd);
    let bytes: Buffer = stored;
    if (isSealedFile(stored)) {
      const seal = activeSeal();
      if (!seal) throw new SealError("seal_key_unavailable");
      bytes = seal.openFile(snapshotSealContext(snapshot.raw_sha256), stored);
    }
    if (bytes.length !== snapshot.byte_length || hashBytes(bytes) !== snapshot.raw_sha256)
      throw new Error("snapshot_hash_mismatch");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** Read-only inventory. Orphans are candidates for reconciliation, never auto-imported. */
export function classifySnapshots(
  root: string,
  registered: ReadonlySet<string>,
): SnapshotRecovery[] {
  try {
    root = realpathSync(root);
  } catch {
    return [...registered].map((raw) => ({ path: raw, kind: "unavailable" }));
  }
  const results: SnapshotRecovery[] = [];
  const seen = new Set<string>();
  for (const name of readdirSync(root)) {
    const reservation = path.join(root, name);
    const raw = path.join(reservation, "snapshot", "raw");
    seen.add(raw);
    try {
      if (!lstatSync(reservation).isDirectory() || realpathSync(reservation) !== reservation)
        throw new Error("unsafe_snapshot");
      if (!readdirSync(reservation).includes("snapshot")) {
        results.push({
          path: registered.has(raw) ? raw : reservation,
          kind: registered.has(raw) ? "unavailable" : "interrupted_snapshot",
        });
        continue;
      }
      const manifest = JSON.parse(
        readFileSync(path.join(reservation, "snapshot", "manifest.json"), "utf8"),
      ) as SourceSnapshot;
      if (manifest.raw_path !== raw) throw new Error("snapshot_manifest_mismatch");
      verifySnapshot(root, manifest);
      results.push({ path: raw, kind: registered.has(raw) ? "registered" : "orphan" });
    } catch {
      results.push({ path: raw, kind: registered.has(raw) ? "unavailable" : "conflict" });
    }
  }
  for (const raw of registered)
    if (!seen.has(raw)) results.push({ path: raw, kind: "unavailable" });
  return results;
}
