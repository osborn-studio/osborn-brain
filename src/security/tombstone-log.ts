import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { USER_ID } from "./content-seal.ts";

/**
 * Local tombstone chain (spec 7.4). Each line is either an entry
 * `{op_id, user, key_version, at, prev_local_hash, local_hash}` with
 * `local_hash = sha256(canonical_json({op_id,user,key_version,at,prev_local_hash}))`, or an
 * independent confirmation `{confirm_for, seq, ledger_hash}` appended after the ledger acknowledged
 * the entry. The ledger's `seq` and hash are never part of the local hash: an entry is final once
 * written and nothing is rewritten.
 */
export const GENESIS = "0".repeat(64);
export interface LocalEntry {
  op_id: string;
  user: string;
  key_version: number;
  at: string;
  prev_local_hash: string;
  local_hash: string;
}
export interface Confirmation {
  confirm_for: string;
  seq: number;
  ledger_hash: string;
}
export class TombstoneError extends Error {
  constructor(
    readonly code:
      | "tombstone_chain_broken"
      | "tombstone_conflict"
      | "tombstone_log_unreadable"
      | "tombstone_confirm_unknown",
  ) {
    super(code);
  }
}
/** Sorted keys, no whitespace, UTF-8. */
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, sort(x)]),
      );
    return v;
  };
  return JSON.stringify(sort(value));
}
export const localHash = (e: Omit<LocalEntry, "local_hash">) =>
  createHash("sha256")
    .update(
      canonicalJson({
        op_id: e.op_id,
        user: e.user,
        key_version: e.key_version,
        at: e.at,
        prev_local_hash: e.prev_local_hash,
      }),
    )
    .digest("hex");

export class TombstoneLog {
  constructor(readonly file: string) {}
  /** Parses and verifies the whole file: the chain must be continuous from the genesis hash. */
  read(): { entries: LocalEntry[]; confirmations: Map<string, Confirmation> } {
    if (!existsSync(this.file)) return { entries: [], confirmations: new Map() };
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch {
      throw new TombstoneError("tombstone_log_unreadable");
    }
    const entries: LocalEntry[] = [];
    const confirmations = new Map<string, Confirmation>();
    let head = GENESIS;
    for (const line of text.split("\n")) {
      if (!line) continue;
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line);
      } catch {
        throw new TombstoneError("tombstone_chain_broken");
      }
      if ("confirm_for" in row) {
        const entry = entries.find((e) => e.op_id === row.confirm_for);
        if (
          !entry ||
          !Number.isSafeInteger(row.seq) ||
          typeof row.ledger_hash !== "string" ||
          Object.keys(row).length !== 3
        )
          throw new TombstoneError("tombstone_chain_broken");
        const prior = confirmations.get(entry.op_id);
        if (prior && (prior.seq !== row.seq || prior.ledger_hash !== row.ledger_hash))
          throw new TombstoneError("tombstone_chain_broken");
        confirmations.set(entry.op_id, row as unknown as Confirmation);
        continue;
      }
      const entry = row as unknown as LocalEntry;
      if (
        typeof entry.op_id !== "string" ||
        !USER_ID.test(entry.user) ||
        !Number.isSafeInteger(entry.key_version) ||
        typeof entry.at !== "string" ||
        entry.prev_local_hash !== head ||
        entry.local_hash !== localHash(entry)
      )
        throw new TombstoneError("tombstone_chain_broken");
      if (entries.some((e) => e.op_id === entry.op_id))
        throw new TombstoneError("tombstone_chain_broken");
      entries.push(entry);
      head = entry.local_hash;
    }
    return { entries, confirmations };
  }
  head(): string {
    return this.read().entries.at(-1)?.local_hash ?? GENESIS;
  }
  has(user: string): boolean {
    return this.read().entries.some((e) => e.user === user);
  }
  users(): Set<string> {
    return new Set(this.read().entries.map((e) => e.user));
  }
  #write(row: object) {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const fd = openSync(
      this.file,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeSync(fd, `${JSON.stringify(row)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // The file's own directory entry (first line) must survive a power loss too.
    const directory = openSync(path.dirname(this.file), "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  }
  /** Idempotent by op_id: the same content returns the existing entry, different content conflicts. */
  append(input: Pick<LocalEntry, "op_id" | "user" | "key_version" | "at">): LocalEntry {
    const { entries } = this.read();
    const existing = entries.find((e) => e.op_id === input.op_id);
    if (existing) {
      if (
        existing.user !== input.user ||
        existing.key_version !== input.key_version ||
        existing.at !== input.at
      )
        throw new TombstoneError("tombstone_conflict");
      return existing;
    }
    const prev = entries.at(-1)?.local_hash ?? GENESIS;
    const entry: LocalEntry = { ...input, prev_local_hash: prev, local_hash: "" };
    entry.local_hash = localHash(entry);
    this.#write(entry);
    return entry;
  }
  /** Records the ledger's seq and hash as a separate line (idempotent for identical values). */
  confirm(op_id: string, seq: number, ledger_hash: string) {
    const { entries, confirmations } = this.read();
    if (!entries.some((e) => e.op_id === op_id))
      throw new TombstoneError("tombstone_confirm_unknown");
    const prior = confirmations.get(op_id);
    if (prior) {
      if (prior.seq !== seq || prior.ledger_hash !== ledger_hash)
        throw new TombstoneError("tombstone_conflict");
      return;
    }
    this.#write({ confirm_for: op_id, seq, ledger_hash });
  }
  contents(): string {
    return existsSync(this.file) ? readFileSync(this.file, "utf8") : "";
  }
}
