import type { Database } from "bun:sqlite";

/**
 * The encryption surface of the Brain host (spec 7.4): where user content may live and how each
 * place is protected. Every column of the live schema must be classified here; a new column that
 * is not listed fails `scripts/encryption-surface.ts --check` (run in CI), so content cannot
 * quietly reach disk through a future change.
 *
 *  sealed        AES-256-GCM per record, AAD {table,row_id,user_id,key_version}
 *  partial       the column mixes metadata and sealed fields (see `note`)
 *  metadata      ids, state, times, user_id, hashes: plaintext by design
 *  forbidden     content must never be written for a sealed tenant
 */
export type Protection = "sealed" | "partial" | "metadata" | "forbidden";
export interface Column {
  protection: Protection;
  note?: string;
}
const m: Column = { protection: "metadata" };
const sealed = (note?: string): Column => ({ protection: "sealed", ...(note ? { note } : {}) });
const forbidden = (note: string): Column => ({ protection: "forbidden", note });

export const TABLES: Record<string, Record<string, Column>> = {
  documents: { canonical_id: m, source_key: m, created_at: m },
  locators: {
    locator: { ...m, note: "logical or acquisition path, never content" },
    canonical_id: m,
  },
  versions: {
    version_id: m,
    canonical_id: m,
    raw_sha256: m,
    snapshot_json: sealed("source key, paths and hashes of the raw snapshot"),
    availability: m,
  },
  jobs: {
    job_id: m,
    canonical_id: m,
    version_id: m,
    processing_revision: m,
    stage: m,
    stage_index: m,
    skill_version: m,
    prompt_version: m,
    config_hash: m,
    state: m,
    updated_at: m,
    next_retry_at: m,
    error_class: m,
    latest_attempt: m,
  },
  attempts: {
    attempt_id: m,
    job_id: m,
    worker_id: m,
    startup_identity: m,
    lease_token: m,
    lease_until: m,
    heartbeat: m,
    input_hash: m,
    output_hash: m,
    receipt_id: m,
    external_sent: m,
  },
  receipts: {
    receipt_id: m,
    job_id: m,
    input_hash: m,
    output: sealed("stage output"),
    output_hash: m,
    raw_receipt: sealed("raw provider response"),
    raw_hash: m,
    validator: m,
  },
  results: {
    job_id: m,
    output: {
      protection: "partial",
      note: "hash and artifact id stay plaintext; every other stage output is sealed",
    },
    output_hash: m,
  },
  control: { singleton: m, pause_intent: m },
  worker: { singleton: m, worker_id: m, startup_identity: m },
  events: {
    offset: m,
    event_id: m,
    idempotency_key: m,
    event_json: {
      protection: "partial",
      note: "envelope and ids are metadata; BRIDGE_SEALED_FIELDS of pa_bridge records are sealed",
    },
  },
  budget_batches: { batch_id: m, max_calls: m, max_microusd: m },
  budget_jobs: { job_id: m, batch_id: m },
  budget_reservations: { attempt_id: m, job_id: m, batch_id: m, reserve_microusd: m, outcome: m },
  budget_settlements: {
    attempt_id: m,
    cost_microusd: m,
    cost_basis: m,
    receipt_json: { ...m, note: "status, ids, hashes and cost only" },
    raw_receipt: sealed("raw provider response"),
  },
  processing_inputs: {
    version_id: m,
    revision: m,
    input_json: { ...m, note: "fixed question, policy and model; never article text" },
  },
  owner_judgments: {
    judgment_id: m,
    idempotency_key: m,
    canonical_id: m,
    version_id: m,
    artifact_id: m,
    text: forbidden("owner judgments are refused for pa-machine sources"),
    author: m,
    created_at: m,
    input_json: forbidden("same"),
    record_json: forbidden("same"),
  },
  wiki_revisions: {
    revision_id: m,
    idempotency_key: m,
    question: forbidden("Wiki revisions never cover pa-machine sources"),
    text: forbidden("same"),
    previous_revision_id: m,
    author: m,
    created_at: m,
    content_hash: m,
    input_json: forbidden("same"),
    record_json: forbidden("same"),
  },
  inbox_entries: {
    entry_id: m,
    source_key: m,
    canonical_id: m,
    version_id: m,
    record_json: forbidden("the IMA inbox is not configured on the cloud host"),
    updated_at: m,
  },
  claim_cursor: { user_id: m, request_id: m, state: m, updated_at: m },
};
/** Files and directories under the runtime root. */
export const FILES: { pattern: string; protection: Protection | "temporary"; note: string }[] = [
  {
    pattern: "sources/<id>/snapshot/raw",
    protection: "sealed",
    note: "file seal, context file:snapshot_raw",
  },
  {
    pattern: "sources/<id>/snapshot/manifest.json",
    protection: "metadata",
    note: "source key, hashes, sizes",
  },
  {
    pattern: "artifacts/<art>/artifact.json",
    protection: "sealed",
    note: "file seal, context file:artifact",
  },
  {
    pattern: "artifacts/<art>/manifest.json",
    protection: "metadata",
    note: "artifact id, plaintext hash and length",
  },
  {
    pattern: "intake/<job>.enc",
    protection: "temporary",
    note: "sealed PA body; removed after ingest, swept at startup",
  },
  {
    pattern: "curator-work/*",
    protection: "temporary",
    note: "helper intermediates; purged after every task and at startup (only the frozen helper script stays)",
  },
  {
    pattern: "provider-work/*",
    protection: "temporary",
    note: "never used by the DeepSeek provider; swept at startup",
  },
  {
    pattern: "backups/*",
    protection: "sealed",
    note: "SQLite image + sealed files; manifest v2 cipher:true",
  },
];
export interface SurfaceProblem {
  table: string;
  column: string | null;
  code: "unclassified_table" | "unclassified_column" | "stale_registry_column";
}
/** Compares the registry with a live database schema. */
export function checkSchema(database: Database): SurfaceProblem[] {
  const problems: SurfaceProblem[] = [];
  const tables = database
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
    .map((row) => row.name);
  for (const table of tables) {
    const registered = TABLES[table];
    if (!registered) {
      problems.push({ table, column: null, code: "unclassified_table" });
      continue;
    }
    const columns = database
      .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
      .all()
      .map((c) => c.name);
    for (const column of columns)
      if (!registered[column]) problems.push({ table, column, code: "unclassified_column" });
    for (const column of Object.keys(registered))
      if (!columns.includes(column))
        problems.push({ table, column, code: "stale_registry_column" });
  }
  for (const table of Object.keys(TABLES))
    if (!tables.includes(table))
      problems.push({ table, column: null, code: "stale_registry_column" });
  return problems;
}
export function inventory() {
  return {
    schema: "osborn-brain/encryption-surface/1",
    tables: Object.entries(TABLES).map(([table, columns]) => ({
      table,
      columns: Object.entries(columns).map(([column, c]) => ({ column, ...c })),
    })),
    files: FILES,
  };
}
