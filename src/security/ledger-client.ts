import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { TombstoneError, type TombstoneLog } from "./tombstone-log.ts";

/**
 * Client of the independent deletion ledger's tombstone contract (spec 5, P3-d):
 *   tombstone_append { namespace, op_id, subject, expected_prev_head_hash, log_head_hash }
 *   tombstone_head -> { max_seq, hash, log_head_hash }
 *   tombstone_chain { since_seq } -> records
 * The server side lives in ops/deletion-ledger (owned by P3-d); this file only speaks the contract.
 */
export const BRAIN_NAMESPACE = "brain";
export interface LedgerRecord {
  seq: number;
  namespace: string;
  op_id: string;
  subject: string;
  prev_head_hash: string;
  log_head_hash: string;
  hash: string;
  created_at: string;
  receipt: string;
  replayed?: boolean;
}
export interface LedgerHead {
  max_seq: number;
  hash: string;
  log_head_hash: string;
}
export class LedgerError extends Error {
  constructor(readonly code: "LEDGER_CONFLICT" | "LEDGER_UNAVAILABLE" | "LEDGER_INVALID") {
    super(code);
  }
}
export interface LedgerClient {
  /** `HMAC(user)`: the same pseudonymous subject PA derives for the user. */
  subject(user: string): string;
  head(): Promise<LedgerHead>;
  /** Idempotent by (namespace, op_id): a replay returns the original record. */
  append(input: {
    op_id: string;
    user: string;
    expected_prev_head_hash: string;
    log_head_hash: string;
  }): Promise<LedgerRecord>;
  chain(sinceSeq: number): Promise<LedgerRecord[]>;
}
export const subjectOf = (indexKey: string, user: string) =>
  createHmac("sha256", indexKey).update(`pa-personal-v1:${user}`).digest("hex");

export interface LedgerConfig {
  url: string;
  token: string;
  namespace_id: string;
  runtime_generation: number;
  /** The same stable index key PA uses (BRAIN_READING_LEDGER_INDEX_KEY). */
  subject_key: string;
}
export function readLedgerConfig(file: string): LedgerConfig {
  const value = JSON.parse(readFileSync(file, "utf8")) as LedgerConfig;
  if (
    typeof value.url !== "string" ||
    !value.url.startsWith("https://") ||
    typeof value.token !== "string" ||
    value.token.length < 32 ||
    typeof value.namespace_id !== "string" ||
    !Number.isSafeInteger(value.runtime_generation) ||
    value.runtime_generation < 1 ||
    typeof value.subject_key !== "string" ||
    value.subject_key.length < 32
  )
    throw new LedgerError("LEDGER_INVALID");
  return value;
}
export function httpLedger(config: LedgerConfig, fetcher: typeof fetch = fetch): LedgerClient {
  async function call(action: string, extra: Record<string, unknown>) {
    let response: Response;
    let data: Record<string, unknown>;
    try {
      response = await fetcher(config.url, {
        method: "POST",
        redirect: "error",
        headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          protocol: "brain-deletion-ledger/1",
          action,
          namespace_id: config.namespace_id,
          runtime_generation: config.runtime_generation,
          ...extra,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      data = (await response.json()) as Record<string, unknown>;
    } catch {
      throw new LedgerError("LEDGER_UNAVAILABLE");
    }
    if (!response.ok || !data || typeof data !== "object") {
      throw new LedgerError(
        data?.code === "LEDGER_CONFLICT" ? "LEDGER_CONFLICT" : "LEDGER_UNAVAILABLE",
      );
    }
    return data;
  }
  return {
    subject: (user) => subjectOf(config.subject_key, user),
    async head() {
      const data = await call("tombstone_head", {});
      if (
        !Number.isSafeInteger(data.max_seq) ||
        typeof data.hash !== "string" ||
        typeof data.log_head_hash !== "string"
      )
        throw new LedgerError("LEDGER_INVALID");
      return data as unknown as LedgerHead;
    },
    async append(input) {
      const subject = subjectOf(config.subject_key, input.user);
      const data = await call("tombstone_append", {
        namespace: BRAIN_NAMESPACE,
        op_id: input.op_id,
        subject,
        expected_prev_head_hash: input.expected_prev_head_hash,
        log_head_hash: input.log_head_hash,
      });
      const record = data.record as LedgerRecord | undefined;
      if (
        !record ||
        record.op_id !== input.op_id ||
        record.subject !== subject ||
        record.log_head_hash !== input.log_head_hash ||
        !Number.isSafeInteger(record.seq)
      )
        throw new LedgerError("LEDGER_INVALID");
      return record;
    },
    async chain(sinceSeq) {
      const data = await call("tombstone_chain", { since_seq: sinceSeq });
      if (!Array.isArray(data.records)) throw new LedgerError("LEDGER_INVALID");
      return data.records as LedgerRecord[];
    },
  };
}

export class WatermarkError extends Error {
  constructor(
    readonly code:
      | "watermark_chain_broken"
      | "watermark_local_behind"
      | "watermark_ledger_missing"
      | "watermark_head_mismatch"
      | "watermark_erased_user_has_key",
  ) {
    super(code);
  }
}
/**
 * The restore watermark (spec 7.4): the local chain is continuous, the ledger chain is continuous,
 * every Brain tombstone in the ledger exists locally with the same hash, every confirmed local entry
 * exists in the ledger, the heads agree, and no erased user has a key on this host.
 */
export function verifyWatermark(input: {
  log: TombstoneLog;
  ledger: LedgerRecord[];
  keyUsers: string[];
  subject: (user: string) => string;
}) {
  let local: ReturnType<TombstoneLog["read"]>;
  try {
    local = input.log.read();
  } catch (error) {
    if (error instanceof TombstoneError) throw new WatermarkError("watermark_chain_broken");
    throw error;
  }
  const chain = [...input.ledger].sort((a, b) => a.seq - b.seq);
  for (let i = 1; i < chain.length; i++) {
    const record = chain[i];
    const previous = chain[i - 1];
    if (
      !record ||
      !previous ||
      record.prev_head_hash !== previous.hash ||
      record.seq <= previous.seq
    )
      throw new WatermarkError("watermark_chain_broken");
  }
  const mine = chain.filter((r) => r.namespace === BRAIN_NAMESPACE);
  for (const record of mine) {
    const entry = local.entries.find((e) => e.op_id === record.op_id);
    if (!entry || entry.local_hash !== record.log_head_hash)
      throw new WatermarkError("watermark_local_behind");
    const confirmed = local.confirmations.get(entry.op_id);
    if (confirmed && (confirmed.seq !== record.seq || confirmed.ledger_hash !== record.hash))
      throw new WatermarkError("watermark_chain_broken");
  }
  for (const entry of local.entries) {
    const confirmed = local.confirmations.get(entry.op_id);
    if (confirmed && !mine.some((r) => r.op_id === entry.op_id))
      throw new WatermarkError("watermark_ledger_missing");
  }
  const confirmedEntries = local.entries.filter((e) => local.confirmations.has(e.op_id));
  const lastConfirmed = confirmedEntries.at(-1);
  const lastLedger = mine.at(-1);
  if ((lastConfirmed?.local_hash ?? null) !== (lastLedger?.log_head_hash ?? null))
    throw new WatermarkError("watermark_head_mismatch");
  const erased = new Set([
    ...local.entries.map((e) => input.subject(e.user)),
    ...mine.map((r) => r.subject),
  ]);
  for (const user of input.keyUsers)
    if (erased.has(input.subject(user))) throw new WatermarkError("watermark_erased_user_has_key");
  return { local_entries: local.entries.length, ledger_entries: mine.length };
}
