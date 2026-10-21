import {
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";

/**
 * The single operation lock for key creation, escrow sync, restore import, `erase` and
 * `configure_machine.py remove-owner` (spec 7.4). An O_EXCL file holding the holder's pid, so the
 * Python operator tools and this runtime exclude each other; a dead holder's lock is stale.
 */
export class OperationLocked extends Error {
  constructor(readonly code: "key_operation_in_progress") {
    super(code);
  }
}
/** An unreadable lock file younger than this may still be about to receive its pid. */
export const UNREADABLE_GRACE_MS = 10_000;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};
export function acquireOperationLock(file: string): { release(): void } {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try {
      fd = openSync(
        file,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let holder: { pid?: unknown } | null = null;
      try {
        holder = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        // A holder that died between creating the file and writing its pid leaves an empty/partial
        // file: after a grace period it is stale, like a dead holder's lock.
        let age = 0;
        try {
          age = Date.now() - statSync(file).mtimeMs;
        } catch {
          continue; // vanished meanwhile
        }
        if (age < UNREADABLE_GRACE_MS) throw new OperationLocked("key_operation_in_progress");
        try {
          unlinkSync(file);
        } catch {}
        continue;
      }
      if (typeof holder?.pid === "number" && alive(holder.pid))
        throw new OperationLocked("key_operation_in_progress");
      try {
        unlinkSync(file);
      } catch {}
      continue;
    }
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, at: Math.floor(Date.now() / 1000) }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        try {
          unlinkSync(file);
        } catch {}
      },
    };
  }
  throw new OperationLocked("key_operation_in_progress");
}
export function withOperationLock<T>(file: string, operation: () => T): T {
  const lock = acquireOperationLock(file);
  try {
    return operation();
  } finally {
    lock.release();
  }
}
