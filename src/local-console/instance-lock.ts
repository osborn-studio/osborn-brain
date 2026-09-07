import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export interface ProcessIdentity {
  version: 1;
  pid: number;
  uid: number;
  started: string;
}
type Observation = Omit<ProcessIdentity, "version"> | "dead" | "unknown";
export type ProcessProbe = (pid: number) => Observation;
export type Liveness = boolean | "unknown";
export function probeProcess(pid: number): Observation {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  try {
    // ESRCH is positive absence evidence. EPERM and unavailable ps are never absence.
    try {
      process.kill(pid, 0);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
    }
    const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "uid=", "-o", "lstart="], {
      shell: false,
      encoding: "utf8",
      timeout: 2000,
      maxBuffer: 4096,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
    });
    if (result.error || result.status !== 0) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return "dead";
      }
      return "unknown";
    }
    const match = result.stdout
      .trim()
      .match(/^(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4})$/);
    if (!match?.[1] || !match[2]) return "unknown";
    return { pid, uid: Number(match[1]), started: match[2] };
  } catch {
    return "unknown";
  }
}
export function currentIdentity(probe: ProcessProbe = probeProcess): ProcessIdentity {
  const observed = observe(process.pid, probe);
  if (typeof observed === "string" || observed.uid !== process.getuid?.())
    throw new Error("instance_liveness_unknown");
  return { version: 1, ...observed };
}
function observe(pid: number, probe: ProcessProbe): Observation {
  try {
    const observed = probe(pid);
    if (observed === "dead" || observed === "unknown") return observed;
    if (!observed || observed.pid !== pid || !validIdentity({ ...observed, version: 1 }))
      return "unknown";
    return observed;
  } catch {
    return "unknown";
  }
}
function validIdentity(value: unknown): value is ProcessIdentity {
  if (!value || typeof value !== "object") return false;
  const v = value as ProcessIdentity;
  return (
    Object.keys(v).sort().join() === "pid,started,uid,version" &&
    v.version === 1 &&
    Number.isSafeInteger(v.pid) &&
    v.pid > 0 &&
    Number.isSafeInteger(v.uid) &&
    v.uid >= 0 &&
    typeof v.started === "string" &&
    /^[A-Z][a-z]{2} [A-Z][a-z]{2}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(v.started)
  );
}
export function processLiveness(
  identity: ProcessIdentity,
  probe: ProcessProbe = probeProcess,
): Liveness {
  if (!validIdentity(identity)) return "unknown";
  const observed = observe(identity.pid, probe);
  if (observed === "dead") return false;
  if (observed === "unknown") return "unknown";
  return (
    observed.pid === identity.pid &&
    observed.uid === identity.uid &&
    observed.started === identity.started
  );
}
export function startupLiveness(serialized: string, probe: ProcessProbe = probeProcess): Liveness {
  try {
    return processLiveness(JSON.parse(serialized), probe);
  } catch {
    return "unknown";
  }
}
/** Every ancestor is inspected, including aliases above the configured root. */
export function safeRuntimePath(value: string, missingLeaf = false): Stats | null {
  if (
    typeof value !== "string" ||
    !path.isAbsolute(value) ||
    path.normalize(value) !== value ||
    path.resolve(value) !== value ||
    value === "/" ||
    [...value].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 || character === "\\",
    ) ||
    !value.isWellFormed()
  )
    throw new Error("unsafe_path");
  let current = "";
  const parts = value.split("/").slice(1);
  for (let i = 0; i < parts.length; i++) {
    current += `/${parts[i]}`;
    let info: Stats;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (
        missingLeaf &&
        i === parts.length - 1 &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
      )
        return null;
      throw new Error("unsafe_path");
    }
    if (info.isSymbolicLink() || (i < parts.length - 1 && !info.isDirectory()))
      throw new Error("unsafe_path");
    if (i === parts.length - 1) return info;
  }
  throw new Error("unsafe_path");
}
export function privateDirectory(value: string): Stats {
  const info = safeRuntimePath(value);
  if (!info?.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Error("runtime_not_private");
  return info;
}
function same(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}
interface Owner {
  schema_version: 1;
  runtime_root: string;
  identity: ProcessIdentity;
  token: string;
}
function readOwner(dir: string, root: string) {
  const directory = privateDirectory(dir);
  const file = `${dir}/owner.json`;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      info.size > 4096
    )
      throw new Error();
    const owner = JSON.parse(readFileSync(fd, "utf8")) as Owner;
    if (
      Object.keys(owner).sort().join() !== "identity,runtime_root,schema_version,token" ||
      owner.schema_version !== 1 ||
      owner.runtime_root !== root ||
      !validIdentity(owner.identity) ||
      owner.identity.uid !== process.getuid?.() ||
      !/^[a-f0-9]{64}$/.test(owner.token)
    )
      throw new Error();
    return { owner, directory, info };
  } finally {
    closeSync(fd);
  }
}
function sync(dir: string) {
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
/** A mutation guard inside the old directory serializes reclaim/release. Partial locks fail closed.
 * No recursive removal or rename can accidentally remove a newly acquired replacement directory.
 */
function removeOwned(dir: string, root: string, expected: ReturnType<typeof readOwner>): boolean {
  let guard: Stats | undefined;
  try {
    if (!same(privateDirectory(dir), expected.directory)) return false;
    mkdirSync(`${dir}/mutation`, { mode: 0o700 });
    guard = lstatSync(`${dir}/mutation`);
    const current = readOwner(dir, root);
    if (
      !same(current.directory, expected.directory) ||
      !same(current.info, expected.info) ||
      JSON.stringify(current.owner) !== JSON.stringify(expected.owner) ||
      readdirSync(dir).sort().join() !== "mutation,owner.json"
    )
      return false;
    unlinkSync(`${dir}/owner.json`);
    rmdirSync(`${dir}/mutation`);
    guard = undefined;
    rmdirSync(dir);
    sync(root);
    return true;
  } catch {
    return false;
  } finally {
    if (guard) {
      try {
        if (same(lstatSync(`${dir}/mutation`), guard)) rmdirSync(`${dir}/mutation`);
      } catch {
        /* Preserve unrecognized state. */
      }
    }
  }
}
export function acquireInstanceLock(
  root: string,
  identity: ProcessIdentity,
  alive: (identity: ProcessIdentity) => Liveness = processLiveness,
) {
  privateDirectory(root);
  if (!validIdentity(identity) || identity.uid !== process.getuid?.())
    throw new Error("instance_identity_invalid");
  const dir = `${root}/.instance-lock`;
  let created = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(dir, { mode: 0o700 });
      created = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST")
        throw new Error("instance_lock_unsafe");
      let previous: ReturnType<typeof readOwner>;
      try {
        previous = readOwner(dir, root);
      } catch {
        throw new Error("instance_lock_unsafe");
      }
      const state = alive(previous.owner.identity);
      if (state !== false)
        throw new Error(state === true ? "instance_active" : "instance_liveness_unknown");
      if (!removeOwned(dir, root, previous)) throw new Error("instance_lock_unsafe");
    }
  }
  if (!created) throw new Error("instance_active");
  const owner: Owner = {
    schema_version: 1,
    runtime_root: root,
    identity,
    token: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"),
  };
  // A crash before the owner is durably published leaves an ambiguous lock, never a guessed stale lock.
  const fd = openSync(
    `${dir}/owner.json`,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, JSON.stringify(owner));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  sync(dir);
  sync(root);
  const owned = readOwner(dir, root);
  return { identity, release: () => removeOwned(dir, root, owned) };
}
