import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { type KeyProvider, SealError, USER_ID } from "./content-seal.ts";
import { OperationLocked, withOperationLock } from "./ops-lock.ts";

/** Called whenever a key is created: Mac escrow must exist before the key is used (spec 7.4). */
export type EscrowWriter = (user: string, version: number, key: Buffer) => void;
export interface KeyStoreOptions {
  /** `/var/lib/osborn-brain/user-keys`: 0700, outside the backed-up state tree. */
  dir: string;
  /** Creating a key is allowed (the serving runtime). Restore tools open the store read-only. */
  allowCreate?: boolean;
  escrow?: EscrowWriter;
  /** True once a tombstone or a completed erase exists for the user: no key may exist again. */
  isErased?: (user: string) => boolean;
  /** Host-side escrow copies (`<dir>/<user>/<version>.key.cms`); destroyed together with the key. */
  escrowDir?: string;
}
const KEY_BYTES = 32;
const keyFile = (dir: string, user: string, version: number) =>
  path.join(dir, user, `${version}.key`);

/** Makes directory entries (create, rename, unlink) durable, not only file contents. */
export function fsyncDirectory(directory: string) {
  const fd = openSync(directory, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
/** Overwrite with zeros, flush, unlink (best effort on copy-on-write media; see the runbook). */
export function shredFile(file: string) {
  let fd: number;
  try {
    try {
      chmodSync(file, 0o600); // frozen helper files are read-only
    } catch {}
    fd = openSync(file, constants.O_WRONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const size = fstatSync(fd).size;
    const zeros = Buffer.alloc(Math.min(Math.max(size, 1), 1 << 20));
    for (let written = 0; written < size; ) {
      written += writeSync(fd, zeros, 0, Math.min(zeros.length, size - written), written);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  unlinkSync(file);
  fsyncDirectory(path.dirname(file));
}

/**
 * Host key store: `<dir>/<user>/<key_version>.key` (0600). Creation, escrow, import and destruction
 * are serialized operation records under the shared operation lock and appended to `ops.log`.
 */
export class FileKeyStore implements KeyProvider {
  readonly dir: string;
  readonly #cache = new Map<string, Buffer>();
  constructor(readonly options: KeyStoreOptions) {
    this.dir = options.dir;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
  }
  get lockFile() {
    return path.join(this.dir, ".ops.lock");
  }
  #log(op: string, user: string, version: number) {
    appendFileSync(
      path.join(this.dir, "ops.log"),
      `${JSON.stringify({ at: new Date().toISOString(), op, user, key_version: version })}\n`,
      { mode: 0o600 },
    );
  }
  versions(user: string): number[] {
    if (!USER_ID.test(user)) return [];
    const directory = path.join(this.dir, user);
    if (!existsSync(directory)) return [];
    return readdirSync(directory)
      .map((name) => /^(\d+)\.key$/.exec(name)?.[1])
      .filter((v): v is string => v !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
  }
  escrowVersions(user: string): number[] {
    const root = this.options.escrowDir;
    if (!root || !USER_ID.test(user) || !existsSync(path.join(root, user))) return [];
    return readdirSync(path.join(root, user))
      .map((name) => /^(\d+)\.key\.cms$/.exec(name)?.[1])
      .filter((v): v is string => v !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
  }
  users(): string[] {
    return readdirSync(this.dir).filter((name) => USER_ID.test(name));
  }
  #read(user: string, version: number): Buffer | null {
    const file = keyFile(this.dir, user, version);
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size !== KEY_BYTES)
        throw new SealError("seal_invalid");
      const key = Buffer.alloc(KEY_BYTES);
      if (readSync(fd, key, 0, KEY_BYTES, 0) !== KEY_BYTES) throw new SealError("seal_invalid");
      return key;
    } finally {
      closeSync(fd);
    }
  }
  get(user: string, version: number): Buffer | null {
    if (!USER_ID.test(user) || !Number.isSafeInteger(version) || version < 1) return null;
    const cached = this.#cache.get(`${user}/${version}`);
    if (cached) {
      // A key destroyed by another process (brain-erase) must not stay usable from this cache.
      if (existsSync(keyFile(this.dir, user, version))) return cached;
      cached.fill(0);
      this.#cache.delete(`${user}/${version}`);
      return null;
    }
    const key = this.#read(user, version);
    if (key) this.#cache.set(`${user}/${version}`, key);
    return key;
  }
  current(user: string): { version: number; key: Buffer } | null {
    if (!USER_ID.test(user)) return null;
    const versions = this.versions(user);
    const latest = versions.at(-1);
    if (latest !== undefined) {
      const key = this.get(user, latest);
      return key ? { version: latest, key } : null;
    }
    // No key: either never created, or erased. A user with a tombstone never gets a key again.
    if (!this.options.allowCreate || this.options.isErased?.(user)) return null;
    return this.create(user);
  }
  /** Creates the user's key and its escrow copy as one serialized operation. */
  create(user: string): { version: number; key: Buffer } {
    if (!USER_ID.test(user)) throw new SealError("seal_invalid");
    if (this.options.isErased?.(user)) throw new SealError("seal_user_erased");
    // An erase or restore import may hold the lock for a while: wait briefly, then give up.
    let waited = 0;
    for (;;) {
      try {
        return this.#createLocked(user);
      } catch (error) {
        if (!(error instanceof OperationLocked) || waited >= 5000) throw error;
        Bun.sleepSync(100);
        waited += 100;
      }
    }
  }
  #createLocked(user: string): { version: number; key: Buffer } {
    return withOperationLock(this.lockFile, () => {
      if (this.options.isErased?.(user)) throw new SealError("seal_user_erased");
      // A previous creation may have died after writing the escrow copy but before the host key: that
      // version number is spent (the escrow file is never replaced), so continue after it.
      const version =
        Math.max(this.versions(user).at(-1) ?? 0, this.escrowVersions(user).at(-1) ?? 0) + 1;
      const key = randomBytes(KEY_BYTES);
      mkdirSync(path.join(this.dir, user), { recursive: true, mode: 0o700 });
      // Escrow first: a key that exists only on this host is never used for a record.
      this.options.escrow?.(user, version, key);
      this.#write(user, version, key);
      this.#log("create", user, version);
      return { version, key };
    });
  }
  #write(user: string, version: number, key: Buffer) {
    const file = keyFile(this.dir, user, version);
    const fd = openSync(
      file,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeSync(fd, key);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // The new directory entries too: a key used for durable records must itself survive power loss.
    fsyncDirectory(path.join(this.dir, user));
    fsyncDirectory(this.dir);
    this.#cache.set(`${user}/${version}`, key);
  }
  /** Restore import from the Mac escrow. Refuses a user that was erased. */
  importKey(user: string, version: number, key: Buffer) {
    if (
      !USER_ID.test(user) ||
      key.length !== KEY_BYTES ||
      !Number.isSafeInteger(version) ||
      version < 1
    )
      throw new SealError("seal_invalid");
    if (this.options.isErased?.(user)) throw new SealError("seal_user_erased");
    withOperationLock(this.lockFile, () => {
      // Eligibility is re-checked inside the lock: an erase that finished while this import waited
      // (or was descheduled) must not have its destroyed key written back.
      if (this.options.isErased?.(user)) throw new SealError("seal_user_erased");
      mkdirSync(path.join(this.dir, user), { recursive: true, mode: 0o700 });
      this.#write(user, version, key);
      this.#log("import", user, version);
    });
  }
  /** Step 1 of an erase: every version of the user's key is overwritten and removed. */
  destroyUser(user: string): number[] {
    const destroyed = this.versions(user);
    for (const version of destroyed) {
      shredFile(keyFile(this.dir, user, version));
      this.#cache.delete(`${user}/${version}`);
      this.#log("destroy", user, version);
    }
    const directory = path.join(this.dir, user);
    if (existsSync(directory) && !readdirSync(directory).length)
      rmSync(directory, { recursive: true });
    this.destroyEscrow(user);
    return destroyed;
  }
  /** The host's encrypted escrow copies (recoverable with the backup private key) go with the key. */
  destroyEscrow(user: string) {
    const root = this.options.escrowDir;
    if (!root || !USER_ID.test(user)) return;
    const directory = path.join(root, user);
    if (!existsSync(directory)) return;
    for (const name of readdirSync(directory)) shredFile(path.join(directory, name));
    rmSync(directory, { recursive: true, force: true });
    this.#log("destroy_escrow", user, 0);
  }
  /** Forget in-memory key material for a user (the worker fence). */
  forget(user: string) {
    for (const key of [...this.#cache.keys()])
      if (key.startsWith(`${user}/`)) {
        this.#cache.get(key)?.fill(0);
        this.#cache.delete(key);
      }
  }
  exists(user: string) {
    return this.versions(user).length > 0;
  }
}

/**
 * Escrow copy for the owner's Mac: the key encrypted for the backup certificate (openssl CMS,
 * like the nightly exports), written outside the backed-up state tree where `backup_pull.py` pulls it.
 */
export function cmsEscrow(options: { recipient: string; outDir: string }): EscrowWriter {
  return (user, version, key) => {
    const directory = path.join(options.outDir, user);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const target = path.join(directory, `${version}.key.cms`);
    if (existsSync(target) && lstatSync(target).isFile()) throw new SealError("seal_invalid");
    const result = spawnSync(
      "openssl",
      [
        "cms",
        "-encrypt",
        "-binary",
        "-aes-256-cbc",
        "-outform",
        "DER",
        "-recip",
        options.recipient,
        "-out",
        target,
      ],
      { input: key, timeout: 30_000 },
    );
    if (result.status !== 0 || !existsSync(target)) {
      rmSync(target, { force: true });
      throw new SealError("seal_key_unavailable");
    }
    chmodSync(target, 0o600);
    const handle = openSync(target, constants.O_RDONLY);
    try {
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    fsyncDirectory(directory);
    fsyncDirectory(options.outDir);
  };
}
