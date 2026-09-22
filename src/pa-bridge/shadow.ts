import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { canonicalize, type Scope, type SourceRef, sha256 as sha } from "./contracts.ts";

/** This module is an offline evaluator; normal generators and rankings receive no store handle. */
export type ShadowSourceRef = SourceRef;

export interface ShadowPeriod {
  actor_ref: string;
  owner_scope: Scope;
  evaluation_period_id: string;
}

export interface ExposureCheck {
  exposure_status: "independent" | "assisted_exposed" | "unknown";
  exposure_refs: string[];
  evaluation_period_id: string;
}

export interface ShadowInput {
  owner_scope: Scope;
  evaluation_period_id: string;
  primitive: "WIKI_REL";
  source_refs: ShadowSourceRef[];
  request_bytes: Uint8Array;
  input_cutoff_at: string;
  question_version: string;
  model: string;
  model_config_sha256: string;
  adapter_version: string;
  candidate_set_sha256: string;
  versions: {
    kind: "source" | "claim" | "thesis" | "wiki" | "retrieval" | "chunking" | "entities";
    id: string;
    version: string;
    sha256: string;
  }[];
  /** The complete-request grant covers every source, Wiki, thesis, note and tool-text byte. */
  rights: {
    component_ref: string;
    request_sha256: string;
    policy_ref: string;
    local_processing: boolean;
    external_processing: "deny" | "allowlisted";
    allowed_processors: string[];
    valid_until: string | null;
  }[];
  mode: "disabled" | "fixture";
  fixture?: {
    status: "completed" | "abstained" | "failed";
    choice: "relevant" | "irrelevant" | null;
    confidence: number | null;
  };
}

export interface ShadowRunReceipt {
  run_id: string;
  snapshot_id: string;
  request_key: string;
  request_sha256: string;
  status: "completed" | "abstained" | "failed" | "policy_blocked" | "budget_blocked";
  evaluation_mode: "fixture" | "disabled";
  requested_model: string;
  actual_model: "offline-fixture" | null;
  adapter_version: string;
  attempts: 0;
  started_at: string;
  finished_at: string;
  cost: { status: "not_incurred"; currency: "USD"; amount_micros: 0; budget_micros: 0 };
  rights_check: "allowed_local" | "allowed_external" | "blocked";
  response_sha256: string | null;
}

export interface ExposureEvent extends ShadowPeriod {
  event_id: string;
  subject_refs: ShadowSourceRef[];
  exposed_run_or_artifact_ids: string[];
  displayed_at: string;
  producer_sequence: number;
  receipt_ref: string;
}

export interface ShadowDisplay {
  run: ShadowRunReceipt;
  output: ShadowInput["fixture"] | null;
  exposure: ExposureEvent;
  receipt: {
    receipt_id: string;
    operation: "display" | "replay";
    committed_at: string;
    exposure_event_id: string;
  };
}

/** Reserved injection port. S2 never dispatches it, even when it is supplied. */
export interface ShadowAdapter {
  version: string;
  evaluate(request: Uint8Array): Promise<NonNullable<ShadowInput["fixture"]>>;
}

export interface ExposureLog {
  actor_ref: string;
  owner_scope: Scope;
  evaluation_period_id: string;
  coverage: "complete_since_period_open" | "unknown";
  coverage_started_at: string | null;
  events: ExposureEvent[];
  receipts: ShadowDisplay["receipt"][];
  content_sha256: string;
}

export interface QuarantinedAcceptance {
  acceptance_id: string;
  idempotency_key: string;
  input_sha256: string;
  [key: string]: unknown;
}

interface SnapshotMetadata extends Omit<ShadowInput, "request_bytes" | "fixture"> {
  request_sha256: string;
}
interface StoredRun {
  actor_ref: string;
  owner_scope: Scope;
  evaluation_period_id: string;
  source_refs: ShadowSourceRef[];
  receipt: ShadowRunReceipt;
  output: ShadowInput["fixture"] | null;
}

const SHA = /^[0-9a-f]{64}$/;
const MAX_REQUEST = 2 * 1024 * 1024;
function fail(code: string): never {
  throw new Error(code);
}
function bounded(value: string) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 512 ||
    [...value].some((char) => char.charCodeAt(0) < 32)
  )
    fail("invalid_schema");
}
function timestamp(value: string) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)) || !value.endsWith("Z"))
    fail("invalid_schema");
}
function scopeKey(scope: Scope): string {
  if (!scope || typeof scope !== "object") fail("invalid_schema");
  bounded(scope.user_id);
  if (scope.workspace_id !== null) bounded(scope.workspace_id);
  return canonicalize(scope);
}
function sourceRefs(refs: ShadowSourceRef[], scope: Scope) {
  if (!Array.isArray(refs) || refs.length === 0 || refs.length > 200) fail("invalid_schema");
  for (const ref of refs) {
    for (const key of [ref.owner_system, ref.source_id, ref.version_id]) bounded(key);
    if (scopeKey(ref.owner_scope) !== scopeKey(scope)) fail("scope_denied");
    if (ref.raw_sha256 === null) fail("source_unavailable");
    if (!SHA.test(ref.raw_sha256)) fail("invalid_schema");
  }
}
function periodValid(period: ShadowPeriod) {
  bounded(period.actor_ref);
  scopeKey(period.owner_scope);
  bounded(period.evaluation_period_id);
}
function boundActor(period: ShadowPeriod): void {
  periodValid(period);
  if (period.actor_ref !== period.owner_scope.user_id) fail("scope_denied");
}
function sourceIdentity(ref: ShadowSourceRef) {
  return canonicalize([ref.owner_system, ref.owner_scope, ref.source_id]);
}

/** Unknown coverage is deliberately not equivalent to an unexposed human baseline. */
export function assertBaselineEligible(check: ExposureCheck): void {
  if (check.exposure_status === "assisted_exposed") fail("shadow_exposure_blocks_baseline");
  if (check.exposure_status !== "independent") fail("shadow_exposure_coverage_unknown");
}

export class ShadowStore {
  readonly #db: Database;
  readonly #now: () => string | number;
  #closed = false;

  constructor(options: {
    databasePath: string;
    mainDatabasePath: string;
    now?: () => string | number;
    adapter?: ShadowAdapter;
  }) {
    const dbPath = resolve(options.databasePath);
    const mainPath = resolve(options.mainDatabasePath);
    const canonical = (path: string) =>
      existsSync(path)
        ? realpathSync(path)
        : `${realpathSync(dirname(path))}/${path.slice(dirname(path).length + 1)}`;
    if (canonical(dbPath) === canonical(mainPath)) fail("shadow_database_not_isolated");
    if (existsSync(dbPath) && existsSync(mainPath)) {
      const left = statSync(dbPath);
      const right = statSync(mainPath);
      if (left.dev === right.dev && left.ino === right.ino) fail("shadow_database_not_isolated");
    }
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#db = new Database(dbPath);
    const tables = this.#all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'");
    if (tables.length > 0 && !tables.some((row) => row.name === "shadow_store_metadata")) {
      this.#db.close();
      fail("shadow_database_not_isolated");
    }
    chmodSync(dbPath, 0o600);
    this.#db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS shadow_store_metadata (version INTEGER PRIMARY KEY CHECK(version=1));
      INSERT OR IGNORE INTO shadow_store_metadata VALUES (1);
      CREATE TABLE IF NOT EXISTS shadow_periods (
        actor_ref TEXT NOT NULL, owner_scope TEXT NOT NULL, evaluation_period_id TEXT NOT NULL,
        started_at TEXT NOT NULL, PRIMARY KEY(actor_ref,owner_scope,evaluation_period_id));
      CREATE TABLE IF NOT EXISTS shadow_snapshots (
        snapshot_id TEXT PRIMARY KEY, metadata_json TEXT NOT NULL, request_blob BLOB NOT NULL, request_sha256 TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS shadow_runs (
        run_id TEXT PRIMARY KEY, owner_scope TEXT NOT NULL, evaluation_period_id TEXT NOT NULL,
        snapshot_id TEXT NOT NULL REFERENCES shadow_snapshots(snapshot_id), run_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS shadow_exposures (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL,
        actor_ref TEXT NOT NULL, owner_scope TEXT NOT NULL, evaluation_period_id TEXT NOT NULL,
        event_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS shadow_display_receipts (
        receipt_id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES shadow_exposures(event_id), receipt_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS shadow_quarantined_acceptances (
        idempotency_key TEXT PRIMARY KEY, acceptance_id TEXT UNIQUE NOT NULL, record_sha256 TEXT NOT NULL, record_json TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS shadow_exposures_no_update BEFORE UPDATE ON shadow_exposures BEGIN SELECT RAISE(ABORT,'append_only'); END;
      CREATE TRIGGER IF NOT EXISTS shadow_exposures_no_delete BEFORE DELETE ON shadow_exposures BEGIN SELECT RAISE(ABORT,'append_only'); END;`);
    for (const table of [
      "shadow_periods",
      "shadow_snapshots",
      "shadow_runs",
      "shadow_display_receipts",
      "shadow_quarantined_acceptances",
    ]) {
      for (const operation of ["UPDATE", "DELETE"])
        this.#db.exec(
          `CREATE TRIGGER IF NOT EXISTS ${table}_no_${operation.toLowerCase()} BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'append_only'); END;`,
        );
    }
  }

  /** Call before this period's first run; this cannot backfill historical coverage. */
  openPeriod(period: ShadowPeriod): void {
    boundActor(period);
    this.#db
      .transaction(() => {
        if (
          this.#all(
            "SELECT 1 FROM shadow_periods WHERE actor_ref=? AND owner_scope=? AND evaluation_period_id=?",
            [period.actor_ref, scopeKey(period.owner_scope), period.evaluation_period_id],
          ).length
        )
          return;
        if (
          this.#all(
            "SELECT 1 FROM shadow_runs WHERE owner_scope=? AND evaluation_period_id=? LIMIT 1",
            [scopeKey(period.owner_scope), period.evaluation_period_id],
          ).length
        )
          fail("coverage_started_late");
        this.#exec("INSERT INTO shadow_periods VALUES (?,?,?,?)", [
          period.actor_ref,
          scopeKey(period.owner_scope),
          period.evaluation_period_id,
          this.#time(),
        ]);
      })
      .immediate();
  }

  run(input: ShadowInput): ShadowRunReceipt {
    scopeKey(input.owner_scope);
    bounded(input.evaluation_period_id);
    sourceRefs(input.source_refs, input.owner_scope);
    timestamp(input.input_cutoff_at);
    const now = this.#time();
    if (Date.parse(input.input_cutoff_at) > Date.parse(now)) fail("future_input_cutoff");
    for (const value of [input.question_version, input.model, input.adapter_version])
      bounded(value);
    if (
      input.primitive !== "WIKI_REL" ||
      !["disabled", "fixture"].includes(input.mode) ||
      !(input.request_bytes instanceof Uint8Array) ||
      input.request_bytes.byteLength === 0 ||
      input.request_bytes.byteLength > MAX_REQUEST ||
      !SHA.test(input.model_config_sha256) ||
      !SHA.test(input.candidate_set_sha256)
    )
      fail("invalid_schema");
    if (
      !Array.isArray(input.versions) ||
      input.versions.length === 0 ||
      input.versions.length > 500 ||
      !Array.isArray(input.rights) ||
      input.rights.length > 500
    )
      fail("invalid_schema");
    for (const version of input.versions) {
      if (
        !["source", "claim", "thesis", "wiki", "retrieval", "chunking", "entities"].includes(
          version.kind,
        ) ||
        !SHA.test(version.sha256)
      )
        fail("invalid_schema");
      bounded(version.id);
      bounded(version.version);
    }
    for (const right of input.rights) {
      bounded(right.component_ref);
      bounded(right.policy_ref);
      if (
        !SHA.test(right.request_sha256) ||
        typeof right.local_processing !== "boolean" ||
        !["deny", "allowlisted"].includes(right.external_processing) ||
        !Array.isArray(right.allowed_processors) ||
        right.allowed_processors.length > 100
      )
        fail("invalid_schema");
      right.allowed_processors.forEach(bounded);
      if (right.valid_until !== null) timestamp(right.valid_until);
    }
    const requestBytes = Uint8Array.from(input.request_bytes);
    const requestHash = sha(requestBytes);
    const localAllowed =
      input.rights.length > 0 &&
      input.rights.some(
        (right) =>
          right.component_ref === "complete-request" && right.request_sha256 === requestHash,
      ) &&
      input.rights.every(
        (right) =>
          right.local_processing &&
          (right.valid_until === null || Date.parse(right.valid_until) > Date.parse(now)),
      );
    const externalAllowed =
      localAllowed &&
      input.rights.every(
        (right) =>
          right.external_processing === "allowlisted" &&
          right.allowed_processors.includes(input.model),
      );
    const rightsAllowed = input.mode === "fixture" ? localAllowed : externalAllowed;
    const fixture = input.fixture ?? { status: "abstained", choice: null, confidence: null };
    if (
      !["completed", "abstained", "failed"].includes(fixture.status) ||
      !["relevant", "irrelevant", null].includes(fixture.choice) ||
      (fixture.confidence !== null &&
        (!Number.isFinite(fixture.confidence) ||
          fixture.confidence < 0 ||
          fixture.confidence > 1)) ||
      (fixture.status !== "completed" && (fixture.choice !== null || fixture.confidence !== null))
    )
      fail("invalid_schema");
    const status = !rightsAllowed
      ? "policy_blocked"
      : input.mode === "disabled"
        ? "budget_blocked"
        : fixture.status;
    const { request_bytes: _bytes, fixture: _fixture, ...snapshotInput } = input;
    const metadata: SnapshotMetadata = { ...snapshotInput, request_sha256: requestHash };
    if (Buffer.byteLength(canonicalize(metadata)) > 512 * 1024) fail("input_limit");
    const requestKey = sha(canonicalize(metadata));
    const snapshotId = randomUUID();
    const output = input.mode === "fixture" && rightsAllowed ? structuredClone(fixture) : null;
    const receipt: ShadowRunReceipt = {
      run_id: randomUUID(),
      snapshot_id: snapshotId,
      request_key: requestKey,
      request_sha256: requestHash,
      status,
      evaluation_mode: input.mode,
      requested_model: input.model,
      actual_model: output ? "offline-fixture" : null,
      adapter_version: input.adapter_version,
      attempts: 0,
      started_at: now,
      finished_at: now,
      cost: { status: "not_incurred", currency: "USD", amount_micros: 0, budget_micros: 0 },
      rights_check: !rightsAllowed
        ? "blocked"
        : input.mode === "fixture"
          ? "allowed_local"
          : "allowed_external",
      response_sha256: output ? sha(canonicalize(output)) : null,
    };
    const run: StoredRun = {
      actor_ref: input.owner_scope.user_id,
      owner_scope: input.owner_scope,
      evaluation_period_id: input.evaluation_period_id,
      source_refs: input.source_refs,
      receipt,
      output,
    };
    this.#db
      .transaction(() => {
        this.#exec("INSERT INTO shadow_snapshots VALUES (?,?,?,?)", [
          snapshotId,
          JSON.stringify(metadata),
          requestBytes,
          requestHash,
        ]);
        this.#exec("INSERT INTO shadow_runs VALUES (?,?,?,?,?)", [
          receipt.run_id,
          scopeKey(input.owner_scope),
          input.evaluation_period_id,
          snapshotId,
          JSON.stringify(run),
        ]);
      })
      .immediate();
    return receipt;
  }

  /** Server-only raw input access, always bound to the run's owner and evaluation period. */
  snapshot(runId: string, context: ShadowPeriod): SnapshotMetadata & { request_bytes: Uint8Array } {
    boundActor(context);
    bounded(runId);
    const row = this.#all<{
      metadata_json: string;
      request_blob: Uint8Array;
      request_sha256: string;
      run_json: string;
    }>(
      "SELECT s.*,r.run_json FROM shadow_snapshots s JOIN shadow_runs r ON r.snapshot_id=s.snapshot_id WHERE r.run_id=? AND r.owner_scope=? AND r.evaluation_period_id=?",
      [runId, scopeKey(context.owner_scope), context.evaluation_period_id],
    )[0];
    if (!row) fail("source_unavailable");
    if ((JSON.parse(row.run_json) as StoredRun).actor_ref !== context.actor_ref)
      fail("scope_denied");
    if (sha(row.request_blob) !== row.request_sha256) fail("hash_mismatch");
    return { ...JSON.parse(row.metadata_json), request_bytes: Uint8Array.from(row.request_blob) };
  }

  displayRun(input: ShadowPeriod & { run_id: string }): ShadowDisplay {
    return this.#display(input, "display");
  }

  /** Replay reuses saved bytes and result; it never invokes a provider and still records exposure. */
  replay(input: ShadowPeriod & { run_id: string }): ShadowDisplay {
    return this.#display(input, "replay");
  }

  /** Identifiers only, for the separate review chooser; no result or request is preloaded. */
  listRunIds(scope: Scope, period: string): string[] {
    bounded(period);
    return this.#all<{ run_id: string }>(
      "SELECT run_id FROM shadow_runs WHERE owner_scope=? AND evaluation_period_id=? ORDER BY rowid DESC LIMIT 100",
      [scopeKey(scope), period],
    ).map((row) => row.run_id);
  }

  exposureCheck(
    actor: string,
    scope: Scope,
    period: string,
    refs: ShadowSourceRef[],
  ): ExposureCheck {
    periodValid({ actor_ref: actor, owner_scope: scope, evaluation_period_id: period });
    sourceRefs(refs, scope);
    const identities = new Set(refs.map(sourceIdentity));
    const exposures = this.#all<{ event_json: string }>(
      "SELECT event_json FROM shadow_exposures WHERE actor_ref=? AND owner_scope=? AND evaluation_period_id=? ORDER BY sequence",
      [actor, scopeKey(scope), period],
    )
      .map((row) => JSON.parse(row.event_json) as ExposureEvent)
      .filter((event) => event.subject_refs.some((ref) => identities.has(sourceIdentity(ref))));
    const coverage =
      this.#all(
        "SELECT 1 FROM shadow_periods WHERE actor_ref=? AND owner_scope=? AND evaluation_period_id=?",
        [actor, scopeKey(scope), period],
      ).length > 0;
    return {
      exposure_status: exposures.length ? "assisted_exposed" : coverage ? "independent" : "unknown",
      exposure_refs: exposures.map((event) => event.event_id),
      evaluation_period_id: period,
    };
  }

  /** The callback must synchronously commit its main-store transaction before releasing this lock. */
  withExposureCheck<T>(
    actor: string,
    scope: Scope,
    period: string,
    refs: ShadowSourceRef[],
    callback: (check: ExposureCheck) => T & (T extends PromiseLike<unknown> ? never : unknown),
  ): T {
    if (callback.constructor.name === "AsyncFunction") fail("async_exposure_guard_forbidden");
    return this.#db
      .transaction(() => {
        const result = callback(this.exposureCheck(actor, scope, period, refs));
        if (result && typeof (result as { then?: unknown }).then === "function")
          fail("async_exposure_guard_forbidden");
        return result;
      })
      .immediate();
  }

  /** Result-free provenance for downstream evaluation; no fixture ranking leaves this store. */
  exportExposureLog(period: ShadowPeriod): ExposureLog {
    periodValid(period);
    return this.#db.transaction(() => {
      const params = [period.actor_ref, scopeKey(period.owner_scope), period.evaluation_period_id];
      const opened = this.#all<{ started_at: string }>(
        "SELECT started_at FROM shadow_periods WHERE actor_ref=? AND owner_scope=? AND evaluation_period_id=?",
        params,
      )[0];
      const events = this.#all<{ event_json: string }>(
        "SELECT event_json FROM shadow_exposures WHERE actor_ref=? AND owner_scope=? AND evaluation_period_id=? ORDER BY sequence",
        params,
      ).map((row) => JSON.parse(row.event_json) as ExposureEvent);
      const receipts = this.#all<{ receipt_json: string }>(
        "SELECT r.receipt_json FROM shadow_display_receipts r JOIN shadow_exposures e ON e.event_id=r.event_id WHERE e.actor_ref=? AND e.owner_scope=? AND e.evaluation_period_id=? ORDER BY e.sequence",
        params,
      ).map((row) => JSON.parse(row.receipt_json) as ShadowDisplay["receipt"]);
      const payload: Omit<ExposureLog, "content_sha256"> = {
        ...period,
        coverage: opened ? "complete_since_period_open" : "unknown",
        coverage_started_at: opened?.started_at ?? null,
        events,
        receipts,
      };
      return { ...payload, content_sha256: sha(canonicalize(payload)) };
    })();
  }

  /** Human acceptance remains separate from WikiRevision; this table is never read by ranking. */
  saveQuarantinedAcceptance<T extends QuarantinedAcceptance>(record: T): T {
    bounded(record.acceptance_id);
    bounded(record.idempotency_key);
    if (!SHA.test(record.input_sha256)) fail("invalid_schema");
    const json = canonicalize(record);
    if (Buffer.byteLength(json) > MAX_REQUEST) fail("input_limit");
    return this.#db.transaction(() => {
      const old = this.readQuarantinedAcceptance<T>(record.idempotency_key);
      if (old) {
        if (canonicalize(old) !== json) fail("idempotency_conflict");
        return old;
      }
      this.#exec("INSERT INTO shadow_quarantined_acceptances VALUES (?,?,?,?)", [
        record.idempotency_key,
        record.acceptance_id,
        sha(json),
        json,
      ]);
      return JSON.parse(json) as T;
    })();
  }

  readQuarantinedAcceptance<T extends QuarantinedAcceptance = QuarantinedAcceptance>(
    key: string,
  ): T | null {
    bounded(key);
    const row = this.#all<{ record_json: string; record_sha256: string }>(
      "SELECT record_json,record_sha256 FROM shadow_quarantined_acceptances WHERE idempotency_key=?",
      [key],
    )[0];
    if (!row) return null;
    if (sha(row.record_json) !== row.record_sha256) fail("hash_mismatch");
    return JSON.parse(row.record_json) as T;
  }

  close(): void {
    if (!this.#closed) {
      this.#db.close();
      this.#closed = true;
    }
  }

  #display(
    input: ShadowPeriod & { run_id: string },
    operation: "display" | "replay",
  ): ShadowDisplay {
    boundActor(input);
    bounded(input.run_id);
    const row = this.#all<{ run_json: string }>("SELECT run_json FROM shadow_runs WHERE run_id=?", [
      input.run_id,
    ])[0];
    if (!row) fail("source_unavailable");
    const run = JSON.parse(row.run_json) as StoredRun;
    if (
      scopeKey(run.owner_scope) !== scopeKey(input.owner_scope) ||
      run.evaluation_period_id !== input.evaluation_period_id ||
      run.actor_ref !== input.actor_ref
    )
      fail("scope_denied");
    this.snapshot(input.run_id, input);
    if (run.output && sha(canonicalize(run.output)) !== run.receipt.response_sha256)
      fail("hash_mismatch");
    try {
      return this.#db
        .transaction(() => {
          const now = this.#time();
          const next =
            this.#all<{ next: number }>(
              "SELECT COALESCE(MAX(sequence),0)+1 AS next FROM shadow_exposures",
            )[0]?.next ?? 1;
          const receiptId = randomUUID();
          const event: ExposureEvent = {
            actor_ref: input.actor_ref,
            owner_scope: input.owner_scope,
            evaluation_period_id: input.evaluation_period_id,
            event_id: randomUUID(),
            subject_refs: run.source_refs,
            exposed_run_or_artifact_ids: [input.run_id],
            displayed_at: now,
            producer_sequence: next,
            receipt_ref: receiptId,
          };
          const receipt: ShadowDisplay["receipt"] = {
            receipt_id: receiptId,
            operation,
            committed_at: now,
            exposure_event_id: event.event_id,
          };
          this.#exec(
            "INSERT INTO shadow_exposures (sequence,event_id,actor_ref,owner_scope,evaluation_period_id,event_json) VALUES (?,?,?,?,?,?)",
            [
              next,
              event.event_id,
              input.actor_ref,
              scopeKey(input.owner_scope),
              input.evaluation_period_id,
              JSON.stringify(event),
            ],
          );
          this.#exec("INSERT INTO shadow_display_receipts VALUES (?,?,?)", [
            receiptId,
            event.event_id,
            JSON.stringify(receipt),
          ]);
          return { run: run.receipt, output: run.output, exposure: event, receipt };
        })
        .immediate();
    } catch {
      fail("exposure_persistence_failed");
    }
  }

  #time(): string {
    const raw = this.#now();
    const value = typeof raw === "number" ? new Date(raw).toISOString() : raw;
    timestamp(value);
    return value;
  }
  #all<T>(sql: string, params: (string | number | Uint8Array)[] = []): T[] {
    const statement = this.#db.prepare(sql);
    try {
      return statement.all(...params) as T[];
    } finally {
      statement.finalize();
    }
  }
  #exec(sql: string, params: (string | number | Uint8Array)[]): void {
    const statement = this.#db.prepare(sql);
    try {
      statement.run(...params);
    } finally {
      statement.finalize();
    }
  }
}

/** Use only on a separate offline review surface with server-bound actor/scope, never daily console. */
export function renderShadowEvaluation(
  store: ShadowStore,
  input: ShadowPeriod & { run_id: string },
): string {
  const displayed = store.displayRun(input);
  const htmlEscape = (value: string) =>
    value.replace(
      /[&<>"']/g,
      (char) =>
        ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
    );
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>隔离影子评测</title><main><h1>仅供隔离评测</h1><p>本页已先保存曝光记录。此后同一评测期的相关人工接受不能冒充独立基线。这里的 fixture 不是实际模型判断，不用于日常推荐。</p><dl><dt>运行</dt><dd>${htmlEscape(displayed.run.run_id)}</dd><dt>请求模型</dt><dd>${htmlEscape(displayed.run.requested_model)}</dd><dt>实际执行</dt><dd>${htmlEscape(displayed.run.actual_model ?? "未执行")}</dd><dt>状态</dt><dd>${htmlEscape(displayed.run.status)}</dd><dt>曝光回执</dt><dd>${htmlEscape(displayed.receipt.receipt_id)}</dd></dl><pre>${htmlEscape(JSON.stringify(displayed.output, null, 2))}</pre></main></html>`;
}
