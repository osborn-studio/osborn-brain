import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";

export const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function hashRegularFile(file: string, allowCurrentOwnerWritableAncestors = false) {
  const named = inspect(file, false, allowCurrentOwnerWritableAncestors);
  if (!named?.isFile() || named.mode & 0o022) throw new Error("unsafe_file");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== named.ino || opened.dev !== named.dev)
      throw new Error("unsafe_file");
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (!count) break;
      hash.update(chunk.subarray(0, count));
    }
    const after = fstatSync(fd);
    if (after.ino !== opened.ino || after.dev !== opened.dev || after.size !== opened.size)
      throw new Error("source_changed");
    return { sha256: hash.digest("hex"), size: opened.size };
  } finally {
    closeSync(fd);
  }
}
export function normal(file: string) {
  if (
    !path.isAbsolute(file) ||
    file === "/" ||
    path.resolve(file) !== file ||
    Array.from(file).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    throw new Error("unsafe_path");
}
/** Never canonicalize user input: a symlink, including an ancestor, is an error. */
export function inspect(
  file: string,
  missing = false,
  allowCurrentOwnerWritableAncestors = false,
): Stats | undefined {
  normal(file);
  let current = "";
  const parts = file.slice(1).split("/");
  for (let i = 0; i < parts.length; i++) {
    current += `/${parts[i]}`;
    let s: Stats;
    try {
      s = lstatSync(current);
    } catch (error) {
      if (missing && (error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error("unsafe_path");
    }
    if (s.isSymbolicLink() || (i < parts.length - 1 && !s.isDirectory()))
      throw new Error("unsafe_path");
    // Shared sticky system temp ancestors are safe; other writable ancestors are not.
    if (
      i < parts.length - 1 &&
      s.mode & 0o022 &&
      !(s.uid === 0 && s.mode & 0o1000) &&
      !(allowCurrentOwnerWritableAncestors && s.uid === process.getuid?.())
    )
      throw new Error("unsafe_ancestor_mode");
    if (i === parts.length - 1) return s;
  }
}
export function privatePath(file: string, directory: boolean, missing = false) {
  const s = inspect(file, missing);
  if (!s && missing) return;
  if (
    !s ||
    s.uid !== process.getuid?.() ||
    s.mode & 0o077 ||
    (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1)
  )
    throw new Error("unsafe_private_path");
  return s;
}
export function directory(file: string) {
  if (inspect(file, true)) {
    privatePath(file, true);
    return;
  }
  if (!inspect(path.dirname(file), true)) directory(path.dirname(file));
  mkdirSync(file, { mode: 0o700 });
  privatePath(file, true);
}
export function regular(
  file: string,
  pinnedSource = false,
  allowCurrentOwnerWritableAncestors = false,
) {
  const s = inspect(file, false, allowCurrentOwnerWritableAncestors);
  if (!s?.isFile() || (!pinnedSource && (s.nlink !== 1 || s.mode & 0o022)))
    throw new Error("unsafe_file");
  return s;
}
export function bytes(file: string, limit = 16 * 1024 * 1024, pinnedSource = false) {
  const s = regular(file, pinnedSource);
  if (s.size > limit) throw new Error("file_too_large");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function write(file: string, value: string | Uint8Array, mode = 0o600) {
  directory(path.dirname(file));
  const fd = openSync(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );
  try {
    writeFileSync(fd, value);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function copyPrivateExecutable(source: string, destination: string) {
  const expected = hashRegularFile(source, true);
  directory(path.dirname(destination));
  const sourceFd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  const destinationFd = openSync(
    destination,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o500,
  );
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const count = readSync(sourceFd, chunk, 0, chunk.length, null);
      if (!count) break;
      let offset = 0;
      while (offset < count)
        offset += writeSync(destinationFd, chunk, offset, count - offset, null);
    }
    fsyncSync(destinationFd);
  } finally {
    closeSync(destinationFd);
    closeSync(sourceFd);
  }
  const copied = hashRegularFile(destination);
  if (copied.sha256 !== expected.sha256 || copied.size !== expected.size)
    throw new Error("source_changed");
  return expected;
}
export function inventory(root: string, pinnedSource = false, directories?: string[]): string[] {
  const result: string[] = [];
  function walk(dir: string, rel = "") {
    const s = inspect(dir);
    if (!s?.isDirectory()) throw new Error("unsafe_path");
    for (const name of readdirSync(dir).sort()) {
      const file = path.join(dir, name),
        key = rel + name;
      if (inspect(file)?.isDirectory()) {
        directories?.push(key);
        walk(file, `${key}/`);
      } else {
        regular(file, pinnedSource);
        result.push(key);
      }
    }
  }
  walk(root);
  return result.sort();
}
export function expectedDirectories(files: string[]): string[] {
  const directories = new Set<string>();
  for (const file of files) {
    let parent = path.dirname(file);
    while (parent !== ".") {
      directories.add(parent);
      parent = path.dirname(parent);
    }
  }
  return [...directories].sort();
}
export function freeze(root: string) {
  for (const name of readdirSync(root)) {
    const file = path.join(root, name);
    if (inspect(file)?.isDirectory()) freeze(file);
    else {
      regular(file);
      chmodSync(file, 0o400);
    }
  }
  chmodSync(root, 0o500);
}
/** Publish a transaction-owned frozen tree; older macOS needs owner-write on the moved root. */
export function renameFrozenDirectory(stage: string, destination: string) {
  privatePath(stage, true);
  if ((inspect(stage)?.mode ?? 0) & 0o222) throw new Error("release_not_frozen");
  if (inspect(destination, true)) throw new Error("destination_exists");
  directory(path.dirname(destination));
  let moved = false;
  try {
    // Only the container becomes owner-writable, never its frozen files or descendants.
    chmodSync(stage, 0o700);
    renameSync(stage, destination);
    moved = true;
    chmodSync(destination, 0o500);
  } catch (error) {
    if (moved)
      removeTree(destination); // Only the new transaction-owned tree can be removed.
    else chmodSync(stage, 0o500);
    throw error;
  }
}
/** Only for transaction-owned staging trees, never data, user notes or arbitrary cleanup. */
export function removeTree(root: string) {
  const s = lstatSync(root, { throwIfNoEntry: false });
  if (!s) return;
  if (s.isDirectory() && !s.isSymbolicLink()) {
    chmodSync(root, 0o700);
    for (const name of readdirSync(root)) removeTree(path.join(root, name));
  }
  rmSync(root, { recursive: true, force: true });
}
export function replaceFile(file: string, value: string, mode = 0o600) {
  privatePath(file, false, true);
  const stage = `${file}.stage-${crypto.randomUUID()}`;
  try {
    write(stage, value, mode);
    renameSync(stage, file);
  } finally {
    removeTree(stage);
  }
}
