import {
  EMPTY_HEAD,
  type LedgerClient,
  LedgerError,
  type LedgerRecord,
  ledgerHash,
  subjectOf,
} from "../../src/security/ledger-client.ts";

/** An in-memory model of the P3-d tombstone contract: replay before CAS, CAS on the ledger hash. */
export function fakeLedger(options: { indexKey?: string } = {}) {
  const key = options.indexKey ?? "k".repeat(40);
  const records: LedgerRecord[] = [];
  const faults = {
    /** Throw after committing (the response is lost). */
    loseAppendResponse: 0,
    /** Another writer appends between head() and append(). */
    raceBeforeAppend: 0,
    unavailable: 0,
  };
  const push = (namespace: string, op_id: string, subject: string, log_head_hash: string) => {
    const prev = records.at(-1)?.hash ?? EMPTY_HEAD;
    const base = {
      seq: records.length + 1,
      namespace,
      op_id,
      subject,
      prev_head_hash: prev,
      log_head_hash,
      created_at: `2026-10-21T00:00:${String(records.length).padStart(2, "0")}.000123Z`,
    };
    const record: LedgerRecord = {
      ...base,
      hash: ledgerHash(base),
      receipt: `receipt-${base.seq}`,
    };
    records.push(record);
    return record;
  };
  const client: LedgerClient = {
    subject: (user) => subjectOf(key, user),
    async head() {
      if (faults.unavailable > 0) {
        faults.unavailable -= 1;
        throw new LedgerError("LEDGER_UNAVAILABLE");
      }
      const last = records.at(-1);
      return {
        max_seq: records.length,
        hash: last?.hash ?? EMPTY_HEAD,
        log_head_hash: last?.log_head_hash ?? EMPTY_HEAD,
      };
    },
    async append(input) {
      if (faults.raceBeforeAppend > 0) {
        faults.raceBeforeAppend -= 1;
        push(
          "pa",
          `00000000-0000-4000-8000-0000000009${records.length}`.slice(0, 36),
          "s".repeat(64),
          "p".repeat(64),
        );
      }
      const subject = subjectOf(key, input.user);
      const existing = records.find((r) => r.namespace === "brain" && r.op_id === input.op_id);
      if (existing) {
        if (existing.subject !== subject || existing.log_head_hash !== input.log_head_hash)
          throw new LedgerError("LEDGER_CONFLICT");
        return { ...existing, replayed: true };
      }
      if ((records.at(-1)?.hash ?? EMPTY_HEAD) !== input.expected_prev_head_hash)
        throw new LedgerError("LEDGER_CONFLICT");
      const record = push("brain", input.op_id, subject, input.log_head_hash);
      if (faults.loseAppendResponse > 0) {
        faults.loseAppendResponse -= 1;
        throw new LedgerError("LEDGER_UNAVAILABLE");
      }
      return record;
    },
    async chain(since) {
      return records.filter((r) => r.seq > since);
    },
  };
  return { client, records, faults, push };
}
