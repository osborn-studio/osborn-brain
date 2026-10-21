import {
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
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
  constructor(readonly code: "key_operation_in_progress" | "key_operation_lock_unreadable") {
    super(code);
  }
}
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
      let holder: { pid?: unknown };
      try {
        holder = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        throw new OperationLocked("key_operation_lock_unreadable");
      }
      if (typeof holder.pid === "number" && alive(holder.pid))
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
