import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  classifySnapshots,
  hashBytes,
  type LocalSourceInput,
  type SourceSnapshot,
  snapshotLocalSource,
  verifySnapshot,
  writeSnapshot,
} from "../capture/local-source.ts";
import { type CanonicalId, parseCanonicalId } from "../domain/canonical-identity.ts";
import {
  type CoreEventType,
  type EventActor,
  type JsonObject,
  type LedgerEvent,
  parseEventId,
  validateLedgerEvent,
} from "../domain/event-ledger.ts";
import { activeSeal, isSealedValue, SealError, userOfSourceKey } from "../security/content-seal.ts";
import { imaSourceKey, parseImaMarkdown } from "./ima-source.ts";
import type { InboxItem, InboxRecord, InboxScanStatus } from "./inbox-types.ts";
import type {
  ReadingFeedback,
  ReadingFeedbackInput,
  ReadingPlan,
  ReadingPlanInput,
} from "./reading-types.ts";

/** Domain bodies are plain text, never rendered as HTML or inferred from model output. */
export interface OwnerJudgmentInput {
  idempotency_key: string;
  canonical_id: string;
  version_id: string;
  artifact_id: string | null;
  question: string;
  text: string;
  decision: string;
  reason: string;
  ai_proposal?: { author: "ai"; text: string };
}
export interface OwnerJudgment extends OwnerJudgmentInput {
  judgment_id: string;
  author: "owner";
  created_at: number;
}
export interface ArtifactClaimReference {
  version_id: string;
  artifact_id: string;
  claim_index: number;
}
export interface SourceSpanClaimReference {
  kind: "source_span";
  version_id: string;
  normalized_text_sha256: string;
  start: number;
  end: number;
  quote: string;
}
export type ClaimReference = ArtifactClaimReference | SourceSpanClaimReference;
export interface WikiRevisionInput {
  idempotency_key: string;
  question: string;
  text: string;
  source_version_ids: string[];
  claim_references: ClaimReference[];
  previous_revision_id: string | null;
  change_reason: string;
  dispute_scope: string;
}
export interface WikiRevision extends WikiRevisionInput {
  revision_id: string;
  author: "owner";
  created_at: number;
  content_hash: string;
}
export interface ProcessingPlan {
  version_id: string;
  spec: ProcessingSpec;
  input: JsonObject;
}
export type SafeJob = Omit<Job, "latest_attempt" | "config_hash">;

/** Shared boundary validation: reject prototype and unexpected properties, including nested input. */
export function exactKeys(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => ![...required, ...optional].includes(key))
  )
    throw new Error("invalid_input");
}
export function boundedText(value: unknown, max = 16384): asserts value is string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    !value.isWellFormed() ||
    value.includes("\0")
  )
    throw new Error("invalid_input");
}
/** Bridge record kinds whose named fields carry user content and are sealed per user (spec 7.4). */
export const BRIDGE_SEALED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  cloud_machine_publication: ["analysis"],
  cloud_machine_publication2: ["analysis"],
  cloud_machine_feedback: ["value"],
};
export function controlId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value))
    throw new Error("invalid_read_id");
}
/** Bridge record keys may be scoped by a tenant: `runtime:<user>`, `admission:<user>` (spec 7.3). */
export function bridgeKey(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}(:[A-Za-z0-9_-]{1,64})?$/.test(value))
    throw new Error("invalid_read_id");
}

export const STAGES = [
  "snapshot",
  "rule_score",
  "semantic_score",
  "curate",
  "validate_quotes",
  "commit_result",
  "export",
] as const;
export type Stage = (typeof STAGES)[number];
export type JobState =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "blocked"
  | "interrupted"
  | "outcome_unknown"
  | "conflict";
export interface ProcessingSpec {
  readonly revision: string;
  readonly skill_version: string;
  readonly prompt_version: string;
  readonly config: JsonObject;
}
export interface StoredVersion {
  readonly canonical_id: string;
  readonly version_id: string;
  readonly raw_sha256: string;
  readonly snapshot_json: string;
  readonly availability: "available" | "unavailable";
}
export interface Job {
  readonly job_id: string;
  readonly canonical_id: string;
  readonly version_id: string;
  readonly processing_revision: string;
  readonly stage: Stage;
  readonly stage_index: number;
  readonly skill_version: string;
  readonly prompt_version: string;
  readonly config_hash: string;
  readonly state: JobState;
  readonly updated_at: number;
  readonly next_retry_at: number | null;
  readonly error_class: string | null;
  readonly latest_attempt: string | null;
}
export interface Attempt {
  readonly attempt_id: string;
  readonly job_id: string;
  readonly worker_id: string;
  readonly startup_identity: string;
  readonly lease_token: string;
  readonly lease_until: number;
  readonly heartbeat: number;
  readonly input_hash: string;
  readonly output_hash: string | null;
  readonly receipt_id: string | null;
  readonly external_sent: number;
}
export interface BudgetCost {
  readonly cost_basis: "reported" | "unknown";
  readonly cost_microusd: number | null;
}
export interface BudgetSummary {
  batch_id: string;
  max_calls: number;
  max_microusd: number;
  calls_consumed: number;
  calls_remaining: number;
  completed: number;
  reserved: number;
  blocked: number;
  reported_microusd: number;
  reserved_microusd: number;
  committed_microusd: number;
  remaining_microusd: number;
  cost_basis: "reported" | "estimated" | "unknown";
}
interface Receipt {
  readonly receipt_id: string;
  readonly job_id: string;
  readonly input_hash: string;
  readonly output: string;
  readonly output_hash: string;
  readonly raw_receipt: string;
  readonly raw_hash: string;
  readonly validator: string;
}
export interface StoreOptions {
  readonly path: string;
  readonly snapshots: string;
  readonly now?: () => number;
  readonly startupIdentity?: string;
  /** Open an existing database read-only: no creation, no permission changes, no migrations. */
  readonly readonly?: boolean;
}
const defaultProcessing: ProcessingSpec = {
  revision: "initial",
  skill_version: "unconfigured",
  prompt_version: "unconfigured",
  config: {},
};
const states =
  "'queued','running','succeeded','failed','blocked','interrupted','outcome_unknown','conflict'";

function validBudgetError(status: string, errorClass: unknown): errorClass is string {
  if (status === "outcome_unknown")
    return errorClass === "timeout" || errorClass === "unknown_outcome";
  // Accept bounded provider identifiers, never raw error messages or control characters.
  return (
    status === "failed" &&
    typeof errorClass === "string" &&
    errorClass.length <= 64 &&
    /^[a-z]/.test(errorClass) &&
    !/[^a-z0-9_]/.test(errorClass) &&
    errorClass !== "timeout" &&
    errorClass !== "unknown_outcome"
  );
}

/** One connection/transaction domain; the old ledger and registry remain unchanged. */
export class LocalConsoleStore {
  readonly #db: Database;
  readonly #snapshots: string;
  readonly #now: () => number;
  readonly #workerId = crypto.randomUUID();
  readonly #startup: string;
  #draining = false;
  #closed = false;
  #inboxScan: InboxScanStatus | null = null;

  constructor(options: StoreOptions) {
    this.#startup =
      options.startupIdentity ??
      `${process.pid}:${Math.round(Date.now() - process.uptime() * 1000)}:${crypto.randomUUID()}`;
    if (!path.isAbsolute(options.path) || !path.isAbsolute(options.snapshots))
      throw new Error("invalid_store_path");
    this.#snapshots = options.snapshots;
    this.#now = options.now ?? Date.now;
    if (
      existsSync(options.path) &&
      (!lstatSync(options.path).isFile() || lstatSync(options.path).isSymbolicLink())
    )
      throw new Error("invalid_store_path");
    if (options.readonly) {
      if (!existsSync(options.path)) throw new Error("runtime_unavailable");
      this.#db = new Database(options.path, { readonly: true, strict: true });
      try {
        this.#db.run("PRAGMA busy_timeout = 5000");
      } catch (error) {
        this.#db.close();
        throw error;
      }
      return;
    }
    this.#db = new Database(options.path, { create: true, readwrite: true, strict: true });
    try {
      chmodSync(options.path, 0o600);
      this.#db.run("PRAGMA foreign_keys = ON");
      this.#db.run("PRAGMA busy_timeout = 5000");
      this.#db.run("PRAGMA synchronous = FULL");
      this.#db.run("PRAGMA journal_mode = WAL");
      this.#migrate();
      // Additive performance indexes; older v4 readers remain compatible. No journal/body rewrite.
      this.#db.run(
        "CREATE INDEX IF NOT EXISTS events_bridge_lookup ON events(json_extract(event_json,'$.aggregate_type'),json_extract(event_json,'$.payload.decision'),json_extract(event_json,'$.aggregate_id'),offset DESC)",
      );
      // Per-tenant claim cursors (spec 7.2): additive, one row per tenant overwritten in place, so
      // empty polls never consume journal capacity. No schema-version change: older readers and
      // backups stay valid, and the table travels inside the SQLite image.
      this.#db.run(
        "CREATE TABLE IF NOT EXISTS claim_cursor (user_id TEXT PRIMARY KEY CHECK(length(user_id)=36), request_id TEXT NOT NULL CHECK(length(request_id)=36), state TEXT NOT NULL CHECK(state IN ('idle','claiming')), updated_at INTEGER NOT NULL) STRICT",
      );
      this.#db.run(
        "CREATE INDEX IF NOT EXISTS events_source_access_lookup ON events(json_extract(event_json,'$.payload.record.version_id'),offset DESC) WHERE json_extract(event_json,'$.aggregate_type')='pa_bridge' AND json_extract(event_json,'$.payload.decision')='source_access'",
      );
      // Receipts share this transaction domain; protect the database and WAL sidecars.
      for (const file of [options.path, `${options.path}-wal`, `${options.path}-shm`])
        if (existsSync(file)) chmodSync(file, 0o600);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  async ingest(
    input: Omit<LocalSourceInput, "snapshots" | "sourceKey"> & { readonly sourceKey?: string },
  ) {
    const locator = await realpath(input.locator);
    const known = this.#db
      .query<{ source_key: string }, [string]>(
        "SELECT d.source_key FROM locators l JOIN documents d USING(canonical_id) WHERE l.locator = ?",
      )
      .get(locator);
    const sourceKey = input.sourceKey ?? known?.source_key ?? `local:${crypto.randomUUID()}`;
    if (known && known.source_key !== sourceKey) throw new Error("locator_conflict");
    const registered = this.versions().map(
      (version) => JSON.parse(version.snapshot_json) as SourceSnapshot,
    );
    const snapshot = await snapshotLocalSource(
      { ...input, sourceKey, snapshots: this.#snapshots },
      registered,
    );
    return this.registerSnapshot(snapshot, locator);
  }

  /**
   * Registers bytes that never touched the filesystem in the clear (the sealed intake, spec 7.4).
   * `locator` is a logical, absolute name; the snapshot itself is written sealed when sealing is active.
   */
  async ingestBytes(input: {
    bytes: Buffer;
    locator: string;
    sourceKey: string;
    expectedRawSha256?: string;
    maxBytes?: number;
    sourceCompleteness?: "complete" | "partial" | "unknown";
  }) {
    if (!path.isAbsolute(input.locator)) throw new Error("invalid_source");
    if (input.maxBytes !== undefined && input.bytes.length > input.maxBytes)
      throw new Error("source_too_large");
    const registered = this.versions().map(
      (version) => JSON.parse(version.snapshot_json) as SourceSnapshot,
    );
    const snapshot = await writeSnapshot(
      {
        bytes: input.bytes,
        locator: input.locator,
        snapshots: await realpath(this.#snapshots),
        sourceKey: input.sourceKey,
        ...(input.expectedRawSha256 ? { expectedRawSha256: input.expectedRawSha256 } : {}),
        ...(input.sourceCompleteness ? { sourceCompleteness: input.sourceCompleteness } : {}),
      },
      registered,
    );
    return this.registerSnapshot(snapshot, input.locator);
  }

  registerSnapshot(
    snapshot: SourceSnapshot,
    locator = snapshot.locator,
  ): { canonical_id: CanonicalId; version_id: string } {
    verifySnapshot(this.#snapshots, snapshot);
    return this.#db
      .transaction(() => {
        let document = this.#db
          .query<{ canonical_id: string }, [string]>(
            "SELECT canonical_id FROM documents WHERE source_key = ?",
          )
          .get(snapshot.source_key);
        if (!document) {
          document = { canonical_id: parseCanonicalId(`cnt_${ulid()}`) };
          this.#db.run("INSERT INTO documents VALUES (?, ?, ?)", [
            document.canonical_id,
            snapshot.source_key,
            this.#now(),
          ]);
          // Canonical paths are stable relative object locators, not external filesystem paths.
          this.#event("canonical.created", "canonical", document.canonical_id, {
            canonical_id: document.canonical_id,
            object_type: "source",
            path: `sources/${document.canonical_id}.md`,
            slug: document.canonical_id,
          });
        }
        const owner = this.#db
          .query<{ canonical_id: string }, [string]>(
            "SELECT canonical_id FROM locators WHERE locator = ?",
          )
          .get(locator);
        if (owner && owner.canonical_id !== document.canonical_id)
          throw new Error("locator_conflict");
        if (!owner) {
          this.#db.run("INSERT INTO locators VALUES (?, ?)", [locator, document.canonical_id]);
          this.#decision("local_source", document.canonical_id, "locator_registered", {
            locator,
          });
        }
        const existing = this.#db
          .query<StoredVersion, [string, string]>(
            "SELECT * FROM versions WHERE canonical_id = ? AND raw_sha256 = ?",
          )
          .get(document.canonical_id, snapshot.raw_sha256);
        if (existing)
          return {
            canonical_id: parseCanonicalId(existing.canonical_id),
            version_id: existing.version_id,
          };
        const versionId = `ver_${crypto.randomUUID()}`;
        this.#db.run("INSERT INTO versions VALUES (?, ?, ?, ?, 'available')", [
          versionId,
          document.canonical_id,
          snapshot.raw_sha256,
          this.#sealCol(
            "versions.snapshot_json",
            versionId,
            userOfSourceKey(snapshot.source_key),
            JSON.stringify(snapshot),
          ),
        ]);
        this.#event("capture.received", "local_source", document.canonical_id, {
          canonical_id: document.canonical_id,
          version_id: versionId,
          source_key: snapshot.source_key,
          raw_sha256: snapshot.raw_sha256,
        });
        this.#schedule(document.canonical_id, versionId, defaultProcessing);
        const job = this.jobs(versionId)[0];
        if (!job) throw new Error("missing_snapshot_job");
        const attempt = this.#newAttempt(job, snapshot.raw_sha256);
        this.#db.run("UPDATE attempts SET output_hash = ? WHERE attempt_id = ?", [
          hashBytes(snapshot.raw_sha256),
          attempt.attempt_id,
        ]);
        this.#db.run("INSERT INTO results VALUES (?, ?, ?)", [
          job.job_id,
          snapshot.raw_sha256,
          hashBytes(snapshot.raw_sha256),
        ]);
        this.#transition(job.job_id, "succeeded", null);
        return { canonical_id: parseCanonicalId(document.canonical_id), version_id: versionId };
      })
      .immediate();
  }

  /** One latest observation per stable IMA identity; no processing or provider dispatch. */
  recordInbox(input: InboxRecord): InboxRecord {
    validateInboxRecord(input);
    const record = structuredClone(input);
    if (record.version_id !== null) {
      const version = this.#version(record.version_id);
      const document = this.#db
        .query<{ source_key: string }, [string]>(
          "SELECT source_key FROM documents WHERE canonical_id=?",
        )
        .get(version.canonical_id);
      if (
        version.canonical_id !== record.canonical_id ||
        document?.source_key !== record.source_key
      )
        throw new Error("binding_mismatch");
      if (record.state === "captured") {
        const parsed = parseImaMarkdown(
          verifySnapshot(this.#snapshots, JSON.parse(version.snapshot_json) as SourceSnapshot),
        );
        // Latest Markdown metadata/path may change while this immutable body version is reused.
        if (
          version.availability !== "available" ||
          parsed.bodyState !== "available" ||
          imaSourceKey(parsed) !== record.source_key ||
          parsed.bodyHash !== record.body_sha256
        )
          throw new Error("binding_mismatch");
      }
    }
    return this.#db
      .transaction(() => {
        const old = this.inboxRecord(record.entry_id);
        if (old?.canonical_id && record.canonical_id && old.canonical_id !== record.canonical_id)
          throw new Error("binding_mismatch");
        const serialized = stableConfig(record);
        if (old && stableConfig(old) === serialized) return record;
        this.#db.run(
          "INSERT INTO inbox_entries(entry_id,source_key,canonical_id,version_id,record_json,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(entry_id) DO UPDATE SET canonical_id=excluded.canonical_id,version_id=excluded.version_id,record_json=excluded.record_json,updated_at=excluded.updated_at",
          [
            record.entry_id,
            record.source_key,
            record.canonical_id,
            record.version_id,
            serialized,
            this.#now(),
          ],
        );
        this.#decision("local_inbox", record.entry_id, "inbox_observed", {
          state: record.state,
          error_class: record.error_class,
          canonical_id: record.canonical_id,
          version_id: record.version_id,
          raw_sha256: record.raw_sha256,
          body_sha256: record.body_sha256,
        });
        return record;
      })
      .immediate();
  }

  inboxRecord(entryId: string): InboxRecord | null {
    inboxEntryId(entryId);
    const row = this.#db
      .query<{ record_json: string }, [string]>(
        "SELECT record_json FROM inbox_entries WHERE entry_id=?",
      )
      .get(entryId);
    return row ? (JSON.parse(row.record_json) as InboxRecord) : null;
  }

  listInbox(limit = 100): InboxItem[] {
    pageBounds(limit, 0);
    return this.#db
      .query<{ record_json: string; updated_at: number }, [number]>(
        "SELECT record_json,updated_at FROM inbox_entries ORDER BY updated_at DESC,entry_id LIMIT ?",
      )
      .all(limit)
      .map((row) => {
        const {
          locator: _,
          source_key: __,
          ...record
        } = JSON.parse(row.record_json) as InboxRecord;
        let artifact_id: string | null = null;
        let processing_state: InboxItem["processing_state"] = "unprocessed";
        let processing_error: string | null = null;
        if (record.state === "captured" && record.version_id) {
          const latest = this.#db
            .query<{ processing_revision: string }, [string]>(
              "SELECT processing_revision FROM jobs WHERE version_id=? AND processing_revision!='initial' ORDER BY rowid DESC LIMIT 1",
            )
            .get(record.version_id);
          if (latest) {
            const jobs = this.jobs(record.version_id).filter(
              (job) => job.processing_revision === latest.processing_revision,
            );
            const commit = jobs.find(
              (job) => job.stage === "commit_result" && job.state === "succeeded",
            );
            const result = commit ? this.#result(commit.job_id) : null;
            if (
              result &&
              /^art_[a-f0-9]{64}$/.test(result.output) &&
              result.output_hash === hashBytes(result.output)
            ) {
              artifact_id = result.output;
              processing_state = "ready";
            } else {
              const failure = jobs.find((job) =>
                ["failed", "blocked", "interrupted", "outcome_unknown", "conflict"].includes(
                  job.state,
                ),
              );
              if (failure) {
                processing_state = "needs_attention";
                processing_error = safeJob(failure).error_class;
              } else
                processing_state = jobs.some((job) => job.state === "running")
                  ? "running"
                  : "queued";
            }
          }
        }
        return {
          ...record,
          updated_at: row.updated_at,
          artifact_id,
          processing_state,
          processing_error,
        };
      });
  }

  /** Local reading records live in the existing append-only ledger and v4 backups. */
  readingPlanReplay(input: ReadingPlanInput): ReadingPlan | null {
    return this.#readingReplay<ReadingPlan>("plan", input);
  }

  saveReadingPlan(input: ReadingPlanInput, plan: ReadingPlan): ReadingPlan {
    return this.#db
      .transaction(() => {
        const replay = this.readingPlanReplay(input);
        if (replay) return replay;
        if (
          plan.author !== "system" ||
          stableConfig(plan.input) !== stableConfig(input) ||
          !/^rplan_[a-f0-9]{64}$/.test(plan.plan_id) ||
          Buffer.byteLength(JSON.stringify(plan)) >= 1024 * 1024
        )
          throw new Error("invalid_reading_plan");
        this.#event(
          "decision.accepted",
          "local_reading",
          plan.plan_id,
          {
            decision: "reading_plan_created",
            input: input as unknown as JsonObject,
            record: plan as unknown as JsonObject,
          },
          { idempotencyKey: `local-reading:plan:${input.idempotency_key}` },
        );
        return structuredClone(plan);
      })
      .immediate();
  }

  readReadingPlan(planId?: string): ReadingPlan | null {
    if (planId !== undefined && !/^rplan_[a-f0-9]{64}$/.test(planId))
      throw new Error("invalid_read_id");
    const row = this.#budgetRows<{ event_json: string }>(
      "SELECT event_json FROM events WHERE json_extract(event_json,'$.aggregate_type')='local_reading' AND json_extract(event_json,'$.payload.decision')='reading_plan_created' AND (?1 IS NULL OR json_extract(event_json,'$.aggregate_id')=?1) ORDER BY offset DESC LIMIT 1",
      [planId ?? null],
    )[0];
    return row ? (JSON.parse(row.event_json).payload.record as ReadingPlan) : null;
  }

  saveReadingFeedback(input: ReadingFeedbackInput): ReadingFeedback {
    return this.#db
      .transaction(() => {
        const replay = this.#readingReplay<ReadingFeedback>("feedback", input);
        if (replay) return replay;
        const plan = this.readReadingPlan(input.plan_id);
        if (!plan?.items.some((item) => item.version_id === input.version_id))
          throw new Error("reading_binding_mismatch");
        const record: ReadingFeedback = {
          ...structuredClone(input),
          feedback_id: `rfb_${hashBytes(stableConfig(input))}`,
          author: "owner",
          created_at: this.#now(),
        };
        this.#event(
          "decision.accepted",
          "local_reading",
          input.plan_id,
          {
            decision: "reading_feedback_saved",
            input: input as unknown as JsonObject,
            record: record as unknown as JsonObject,
          },
          {
            idempotencyKey: `local-reading:feedback:${input.idempotency_key}`,
            actor: { actor_type: "user", actor_id: "owner" },
          },
        );
        return record;
      })
      .immediate();
  }

  /** Latest owner record per stage/version, bounded in SQL without replaying all events in JS. */
  readingFeedback(planId: string): ReadingFeedback[] {
    if (!/^rplan_[a-f0-9]{64}$/.test(planId)) throw new Error("invalid_read_id");
    return this.#budgetRows<{ event_json: string }>(
      `SELECT event_json FROM (SELECT event_json,offset,ROW_NUMBER() OVER (
        PARTITION BY json_extract(event_json,'$.payload.record.version_id'),json_extract(event_json,'$.payload.record.stage') ORDER BY offset DESC) AS n
        FROM events WHERE json_extract(event_json,'$.aggregate_type')='local_reading' AND json_extract(event_json,'$.aggregate_id')=?
        AND json_extract(event_json,'$.payload.decision')='reading_feedback_saved') WHERE n=1 ORDER BY offset LIMIT 200`,
      [planId],
    ).map((row) => JSON.parse(row.event_json).payload.record as ReadingFeedback);
  }

  /** Every saved label of a plan in order, including ones later superseded (for event views). */
  readingFeedbackHistory(planId: string): ReadingFeedback[] {
    if (!/^rplan_[a-f0-9]{64}$/.test(planId)) throw new Error("invalid_read_id");
    // Paged by journal offset so a long history is returned whole, never silently truncated.
    const out: ReadingFeedback[] = [];
    let after = -1;
    for (;;) {
      const page = this.#budgetRows<{ offset: number; event_json: string }>(
        `SELECT offset,event_json FROM events WHERE json_extract(event_json,'$.aggregate_type')='local_reading' AND json_extract(event_json,'$.aggregate_id')=?
          AND json_extract(event_json,'$.payload.decision')='reading_feedback_saved' AND offset>? ORDER BY offset LIMIT 1000`,
        [planId, after],
      );
      for (const row of page)
        out.push(JSON.parse(row.event_json).payload.record as ReadingFeedback);
      if (page.length < 1000) return out;
      after = page[page.length - 1]!.offset;
    }
  }

  #readingReplay<T>(kind: "plan" | "feedback", input: { idempotency_key: string }): T | null {
    controlId(input.idempotency_key);
    const row = this.#budgetRows<{ event_json: string }>(
      "SELECT event_json FROM events WHERE idempotency_key=? LIMIT 1",
      [`local-reading:${kind}:${input.idempotency_key}`],
    )[0];
    if (!row) return null;
    const payload = JSON.parse(row.event_json).payload;
    if (stableConfig(payload.input) !== stableConfig(input))
      throw new Error("reading_idempotency_conflict");
    return payload.record as T;
  }

  readingSnapshotMetadata(versionId: string): Pick<SourceSnapshot, "byte_length" | "raw_sha256"> {
    this.assertSourceAccess(versionId);
    checkReadId(versionId, "version");
    const version = this.#version(versionId);
    const snapshot = JSON.parse(version.snapshot_json) as SourceSnapshot;
    return { byte_length: snapshot.byte_length, raw_sha256: snapshot.raw_sha256 };
  }

  /** Read-only bounded-plan access: corruption does not trigger a scan of unrelated sources. */
  readingSnapshot(versionId: string): { snapshot: SourceSnapshot; bytes: Buffer } {
    this.assertSourceAccess(versionId);
    checkReadId(versionId, "version");
    const version = this.#version(versionId);
    if (version.availability !== "available") throw new Error("reading_source_unavailable");
    const snapshot = JSON.parse(version.snapshot_json) as SourceSnapshot;
    if (snapshot.byte_length > 2 * 1024 * 1024) throw new Error("reading_source_too_large");
    try {
      return { snapshot, bytes: verifySnapshot(this.#snapshots, snapshot) };
    } catch {
      throw new Error("reading_source_unavailable");
    }
  }

  /** Successful semantic evidence only; the planner separately verifies the frozen source once. */
  readingSemantic(
    versionId: string,
  ): { job: Job; input: JsonObject; output: unknown; output_hash: string } | null {
    checkReadId(versionId, "version");
    const job = this.#budgetRows<Job>(
      "SELECT * FROM jobs WHERE version_id=? AND stage='semantic_score' AND state='succeeded' ORDER BY rowid DESC LIMIT 1",
      [versionId],
    )[0];
    if (!job) return null;
    const result = this.#result(job.job_id);
    if (
      !result ||
      Buffer.byteLength(result.output) > 2 * 1024 * 1024 ||
      hashBytes(result.output) !== result.output_hash
    )
      throw new Error("invalid_semantic_result");
    return {
      job,
      input: this.processingInput(job.job_id),
      output: JSON.parse(result.output) as unknown,
      output_hash: result.output_hash,
    };
  }

  inboxScanStatus(): InboxScanStatus | null {
    if (this.#inboxScan) return structuredClone(this.#inboxScan);
    const saved = this.#persistedInboxScan();
    return saved ? structuredClone(saved) : null;
  }

  #persistedInboxScan(): InboxScanStatus | null {
    const row = this.#db
      .query<{ event_json: string }, []>(
        "SELECT event_json FROM events WHERE json_extract(event_json,'$.aggregate_type')='local_inbox' AND json_extract(event_json,'$.aggregate_id')='scan' AND json_extract(event_json,'$.payload.decision')='inbox_scan' ORDER BY offset DESC LIMIT 1",
      )
      .get();
    return row ? (JSON.parse(row.event_json).payload.status as InboxScanStatus) : null;
  }

  recordInboxScan(input: InboxScanStatus): void {
    validateInboxScan(input);
    const status = structuredClone(input);
    if (status.state !== "running")
      this.#db
        .transaction(() => {
          const old = this.#persistedInboxScan();
          const comparable = (value: InboxScanStatus) =>
            stableConfig({ ...value, last_scan_at: null });
          if (!old || comparable(old) !== comparable(status))
            this.#decision("local_inbox", "scan", "inbox_scan", {
              status: status as unknown as JsonObject,
            });
        })
        .immediate();
    this.#inboxScan = status;
  }

  /** Explicit processing revision only. Re-import and model selection never invoke this. */
  createProcessing(versionId: string, spec: ProcessingSpec): void {
    const machineSource = JSON.parse(this.#version(versionId).snapshot_json) as SourceSnapshot;
    if (machineSource.source_key.startsWith("pa-machine:")) {
      // `pa_<job>` for the first attempt, `pa_<job>_a<n>` for a later one (a fresh local batch).
      const revision = /^pa_([0-9a-f-]{36})(?:_a(\d{1,4}))?$/.exec(spec.revision);
      const grant = this.latestBridgeRecord("cloud_machine_source", revision?.[1] ?? "");
      const pins = grant?.pins as Record<string, unknown> | undefined;
      const job = grant?.job as Record<string, unknown> | undefined;
      const policy = spec.config.policy as Record<string, unknown> | undefined;
      if (
        !grant ||
        !pins ||
        !job ||
        !revision ||
        revision[1] !== grant.job_id ||
        (revision[2] !== undefined && Number(revision[2]) < 2) ||
        machineSource.source_key !==
          `pa-machine:${job.user_id}:${pins.item_id}:${pins.revision_id}` ||
        pins.body_hash !== machineSource.raw_sha256 ||
        spec.config.model !== grant.model ||
        policy?.sensitivity !== "internal" ||
        policy?.provider_policy !== "cloud_allowed" ||
        !this.sourceAccessAllowed(versionId)
      )
        throw new Error("external_processing_denied");
    }
    if (
      (JSON.parse(this.#version(versionId).snapshot_json) as SourceSnapshot).source_key.startsWith(
        "pa:",
      )
    )
      throw new Error("external_processing_denied");
    this.#db
      .transaction(() => {
        const version = this.#version(versionId);
        verifySnapshot(this.#snapshots, JSON.parse(version.snapshot_json) as SourceSnapshot);
        this.#schedule(version.canonical_id, versionId, spec);
        const snapshotJob = this.jobs(versionId).find(
          (job) => job.processing_revision === spec.revision && job.stage === "snapshot",
        );
        if (!snapshotJob || snapshotJob.state === "succeeded") return;
        const attempt = this.#newAttempt(snapshotJob, version.raw_sha256);
        this.#db.run("UPDATE attempts SET output_hash = ? WHERE attempt_id = ?", [
          hashBytes(version.raw_sha256),
          attempt.attempt_id,
        ]);
        this.#db.run("INSERT INTO results VALUES (?, ?, ?)", [
          snapshotJob.job_id,
          version.raw_sha256,
          hashBytes(version.raw_sha256),
        ]);
        this.#transition(snapshotJob.job_id, "succeeded", null);
      })
      .immediate();
  }

  /** Trusted pipeline-only snapshot access. Never resolves the acquisition locator. */
  snapshot(versionId: string): { snapshotRoot: string; snapshot: SourceSnapshot; bytes: Buffer } {
    checkReadId(versionId, "version");
    const version = this.#version(versionId);
    const bytes = this.readSource(versionId);
    if (!bytes) throw new Error("source_unavailable");
    return {
      snapshotRoot: this.#snapshots,
      snapshot: JSON.parse(version.snapshot_json) as SourceSnapshot,
      bytes,
    };
  }

  /** Resolve only registered successful commit outputs, never caller-supplied paths. */
  resolveArtifact(id: string): { artifact_id: string; job: Job } {
    checkReadId(id);
    const jobs = this.#db
      .query<Job, [string, string, string]>(
        "SELECT j.* FROM jobs j JOIN results r ON r.job_id = j.job_id WHERE j.stage = 'commit_result' AND j.state = 'succeeded' AND (r.output = ? OR j.version_id = ? OR j.canonical_id = ?) ORDER BY j.rowid",
      )
      .all(id, id, id);
    const matches = jobs.flatMap((job) => {
      const output = this.readResult(job.job_id);
      if (!output || !/^art_[a-f0-9]{64}$/.test(output)) return [];
      return id === output || id === job.version_id || id === job.canonical_id
        ? [{ artifact_id: output, job }]
        : [];
    });
    if (matches.length !== 1)
      throw new Error(matches.length ? "artifact_ambiguous" : "artifact_unavailable");
    const match = matches[0];
    if (!match) throw new Error("artifact_unavailable");
    return match;
  }

  /** Restart-safe exact replay; an existing batch cannot silently change its limits or members. */
  ensureBudgetBatch(input: {
    batch_id: string;
    job_ids: readonly string[];
    max_calls: number;
    max_usd?: number;
  }): void {
    if (
      typeof input.batch_id !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(input.batch_id) ||
      !Array.isArray(input.job_ids) ||
      !input.job_ids.length ||
      input.job_ids.length > 10 ||
      input.job_ids.some((id) => typeof id !== "string" || !/^job_[a-f0-9]{64}$/.test(id)) ||
      new Set(input.job_ids).size !== input.job_ids.length ||
      !Number.isSafeInteger(input.max_calls) ||
      input.max_calls < 1 ||
      input.max_calls > 12
    )
      throw new Error("invalid_budget_batch");
    const max = usdToMicros(input.max_usd ?? 5);
    this.#db
      .transaction(() => {
        const existing = this.#budgetRows<{ max_calls: number; max_microusd: number }>(
          "SELECT * FROM budget_batches WHERE batch_id = ?",
          [input.batch_id],
        )[0];
        if (!existing) {
          this.createBudgetBatch(input);
          return;
        }
        const members = this.#budgetRows<{ job_id: string }>(
          "SELECT job_id FROM budget_jobs WHERE batch_id = ? ORDER BY job_id",
          [input.batch_id],
        ).map((row) => row.job_id);
        if (
          existing.max_calls !== input.max_calls ||
          existing.max_microusd !== max ||
          JSON.stringify(members) !== JSON.stringify([...input.job_ids].sort())
        )
          throw new Error("budget_batch_conflict");
      })
      .immediate();
  }

  /** Register every input and budget member in one transaction before any execution. */
  registerProcessingBatch(plans: readonly ProcessingPlan[], batchId?: string): Job[] {
    if (!plans.length || plans.length > 5) throw new Error("invalid_input");
    return this.#db
      .transaction(() => {
        const jobs = plans.flatMap((plan) => {
          const encoded = stableConfig(plan.input);
          const existing = this.#budgetRows<{ input_json: string }>(
            "SELECT input_json FROM processing_inputs WHERE version_id=? AND revision=?",
            [plan.version_id, plan.spec.revision],
          )[0];
          if (existing && existing.input_json !== encoded)
            throw new Error("processing_revision_conflict");
          this.createProcessing(plan.version_id, plan.spec);
          if (!existing)
            this.#db.run("INSERT INTO processing_inputs VALUES (?, ?, ?)", [
              plan.version_id,
              plan.spec.revision,
              encoded,
            ]);
          return this.jobs(plan.version_id).filter(
            (job) => job.processing_revision === plan.spec.revision,
          );
        });
        if (batchId)
          this.ensureBudgetBatch({
            batch_id: batchId,
            job_ids: jobs
              .filter((job) => ["semantic_score", "curate"].includes(job.stage))
              .map((job) => job.job_id),
            max_calls: 12,
            max_usd: 5,
          });
        return jobs;
      })
      .immediate();
  }

  pendingControlInputs(): string[] {
    // Later queued stages do not make a stopped revision runnable. Replaying an
    // old failed revision under a new prompt would otherwise produce a false
    // background dependency error; only an explicit retry can reopen that stage.
    return this.#budgetRows<{ job_id: string }>(
      `SELECT MIN(j.job_id) AS job_id FROM jobs j
      JOIN processing_inputs p ON p.version_id=j.version_id AND p.revision=j.processing_revision
      JOIN budget_jobs b ON b.job_id=j.job_id
      WHERE b.batch_id GLOB 'cbatch_*' AND EXISTS (
        SELECT 1 FROM jobs pending
        WHERE pending.version_id=j.version_id AND pending.processing_revision=j.processing_revision
          AND pending.state IN ('queued','interrupted')
          AND NOT EXISTS (
            SELECT 1 FROM jobs prior
            WHERE prior.version_id=pending.version_id AND prior.processing_revision=pending.processing_revision
              AND prior.stage_index<pending.stage_index AND prior.state!='succeeded'
          )
      )
      GROUP BY j.version_id, j.processing_revision ORDER BY MIN(j.rowid) LIMIT 100`,
      [],
    ).map((row) => row.job_id);
  }

  processingInput(jobId: string): JsonObject {
    const job = this.#job(jobId);
    const row = this.#budgetRows<{ input_json: string }>(
      "SELECT input_json FROM processing_inputs WHERE version_id=? AND revision=?",
      [job.version_id, job.processing_revision],
    )[0];
    if (!row) throw new Error("processing_input_unavailable");
    return JSON.parse(row.input_json) as JsonObject;
  }

  jobBudget(jobId: string): string {
    const job = this.#job(jobId);
    const row = this.#budgetRows<{ batch_id: string }>(
      "SELECT b.batch_id FROM budget_jobs b JOIN jobs j ON j.job_id=b.job_id WHERE j.version_id=? AND j.processing_revision=? LIMIT 1",
      [job.version_id, job.processing_revision],
    )[0];
    if (!row) throw new Error("budget_batch_not_found");
    return row.batch_id;
  }

  verifyBudgetMembership(batchId: string, jobIds: readonly string[]): void {
    controlId(batchId);
    const summary = this.budgetSummary(batchId);
    if (summary.max_calls > 12 || summary.max_microusd > 5_000_000 || !jobIds.length)
      throw new Error("invalid_budget_batch");
    for (const id of jobIds) {
      const row = this.#budgetRows<{ batch_id: string }>(
        "SELECT batch_id FROM budget_jobs WHERE job_id=?",
        [id],
      )[0];
      if (row?.batch_id !== batchId) throw new Error("budget_batch_conflict");
    }
  }

  listJobs(limit = 50, offset = 0): SafeJob[] {
    pageBounds(limit, offset);
    return this.#budgetRows<Job>("SELECT * FROM jobs ORDER BY rowid DESC LIMIT ? OFFSET ?", [
      limit,
      offset,
    ]).map(safeJob);
  }
  readJob(id: string): SafeJob {
    if (!/^job_[a-f0-9]{64}$/.test(id)) throw new Error("invalid_read_id");
    return safeJob(this.#job(id));
  }

  saveJudgment(input: OwnerJudgmentInput): OwnerJudgment {
    exactKeys(
      input,
      [
        "idempotency_key",
        "canonical_id",
        "version_id",
        "artifact_id",
        "question",
        "text",
        "decision",
        "reason",
      ],
      ["ai_proposal"],
    );
    controlId(input.idempotency_key);
    for (const text of [input.question, input.text, input.reason]) boundedText(text);
    boundedText(input.decision, 128);
    if (input.ai_proposal !== undefined) {
      exactKeys(input.ai_proposal, ["author", "text"]);
      if (input.ai_proposal.author !== "ai") throw new Error("invalid_input");
      boundedText(input.ai_proposal.text);
    }
    return this.#db
      .transaction(() => {
        const replay = this.#domainReplay<OwnerJudgment>("owner_judgments", input);
        if (replay) {
          this.assertSourceAccess(replay.version_id);
          return replay;
        }
        checkReadId(input.version_id, "version");
        if (this.#version(input.version_id).canonical_id !== input.canonical_id)
          throw new Error("binding_mismatch");
        this.assertSourceAccess(input.version_id);
        if (input.artifact_id !== null) this.#artifactBinding(input.artifact_id, input.version_id);
        const record: OwnerJudgment = {
          ...structuredClone(input),
          judgment_id: `jdg_${crypto.randomUUID()}`,
          author: "owner",
          created_at: this.#now(),
        };
        this.#db.run("INSERT INTO owner_judgments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
          record.judgment_id,
          record.idempotency_key,
          record.canonical_id,
          record.version_id,
          record.artifact_id,
          record.text,
          record.author,
          record.created_at,
          stableConfig(input as unknown as JsonObject),
          JSON.stringify(record),
        ]);
        this.#decision("local_control", record.judgment_id, "owner_judgment_saved", {
          judgment_id: record.judgment_id,
          version_id: record.version_id,
        });
        return record;
      })
      .immediate();
  }

  saveWikiRevision(input: WikiRevisionInput, internal?: { paBridgeAccepted: true }): WikiRevision {
    exactKeys(input, [
      "idempotency_key",
      "question",
      "text",
      "source_version_ids",
      "claim_references",
      "previous_revision_id",
      "change_reason",
      "dispute_scope",
    ]);
    controlId(input.idempotency_key);
    for (const text of [input.question, input.change_reason, input.dispute_scope])
      boundedText(text);
    boundedText(input.text, 65536);
    if (
      !Array.isArray(input.source_version_ids) ||
      !input.source_version_ids.length ||
      input.source_version_ids.length > 5 ||
      new Set(input.source_version_ids).size !== input.source_version_ids.length ||
      !Array.isArray(input.claim_references) ||
      input.claim_references.length > 100
    )
      throw new Error("invalid_input");
    if (input.previous_revision_id !== null) controlId(input.previous_revision_id);
    return this.#db
      .transaction(() => {
        const replay = this.#domainReplay<WikiRevision>("wiki_revisions", input);
        if (replay) {
          for (const version of replay.source_version_ids) this.assertSourceAccess(version);
          return replay;
        }
        if (input.previous_revision_id) {
          const parent = this.readWikiRevision(input.previous_revision_id);
          for (const id of parent.source_version_ids) {
            const source = JSON.parse(this.#version(id).snapshot_json) as SourceSnapshot;
            if (source.source_key.startsWith("pa-machine:"))
              throw new Error("bridge_acceptance_required");
            if (source.source_key.startsWith("pa:")) {
              if (!internal?.paBridgeAccepted) throw new Error("bridge_acceptance_required");
              if (!input.source_version_ids.includes(id)) throw new Error("binding_mismatch");
            }
          }
        }
        for (const id of input.source_version_ids) {
          checkReadId(id, "version");
          this.#version(id);
          this.assertSourceAccess(id);
          if (
            (JSON.parse(this.#version(id).snapshot_json) as SourceSnapshot).source_key.startsWith(
              "pa-machine:",
            )
          )
            throw new Error("bridge_acceptance_required");
          if (
            !internal?.paBridgeAccepted &&
            (JSON.parse(this.#version(id).snapshot_json) as SourceSnapshot).source_key.startsWith(
              "pa:",
            )
          )
            throw new Error("bridge_acceptance_required");
        }
        for (const ref of input.claim_references) {
          if ("kind" in ref) {
            this.validateSourceSpan(ref);
            if (!input.source_version_ids.includes(ref.version_id))
              throw new Error("binding_mismatch");
            continue;
          }
          exactKeys(ref, ["version_id", "artifact_id", "claim_index"]);
          if (
            !input.source_version_ids.includes(ref.version_id) ||
            !Number.isSafeInteger(ref.claim_index) ||
            ref.claim_index < 0
          )
            throw new Error("binding_mismatch");
          const job = this.#artifactBinding(ref.artifact_id, ref.version_id);
          const curate = this.jobs(job.version_id).find(
            (j) => j.processing_revision === job.processing_revision && j.stage === "curate",
          );
          const result = curate && this.readResult(curate.job_id);
          const claims = result ? JSON.parse(result)?.output?.claims : null;
          if (
            !Array.isArray(claims) ||
            !claims[ref.claim_index] ||
            typeof claims[ref.claim_index].quote !== "string" ||
            !claims[ref.claim_index].quote.trim()
          )
            throw new Error("binding_mismatch");
        }
        const latest = this.#budgetRows<{ revision_id: string }>(
          "SELECT revision_id FROM wiki_revisions WHERE question=? ORDER BY rowid DESC LIMIT 1",
          [input.question],
        )[0];
        if ((latest?.revision_id ?? null) !== input.previous_revision_id)
          throw new Error("revision_conflict");
        const record: WikiRevision = {
          ...structuredClone(input),
          revision_id: `wiki_${crypto.randomUUID()}`,
          author: "owner",
          created_at: this.#now(),
          content_hash: hashBytes(input.text),
        };
        this.#db.run("INSERT INTO wiki_revisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
          record.revision_id,
          record.idempotency_key,
          record.question,
          record.text,
          record.previous_revision_id,
          record.author,
          record.created_at,
          record.content_hash,
          stableConfig(input as unknown as JsonObject),
          JSON.stringify(record),
        ]);
        this.#decision("local_control", record.revision_id, "wiki_revision_saved", {
          revision_id: record.revision_id,
          content_hash: record.content_hash,
        });
        return record;
      })
      .immediate();
  }

  #artifactBinding(id: string, versionId: string): Job {
    if (typeof id !== "string" || !/^art_[a-f0-9]{64}$/.test(id))
      throw new Error("invalid_read_id");
    const resolved = this.resolveArtifact(id);
    if (resolved.job.version_id !== versionId) throw new Error("binding_mismatch");
    return resolved.job;
  }
  #domainReplay<T>(
    table: "owner_judgments" | "wiki_revisions",
    input: { idempotency_key: string },
  ): T | null {
    const row = this.#budgetRows<{ input_json: string; record_json: string }>(
      `SELECT input_json, record_json FROM ${table} WHERE idempotency_key=?`,
      [input.idempotency_key],
    )[0];
    if (!row) return null;
    if (row.input_json !== stableConfig(input as unknown as JsonObject))
      throw new Error("idempotency_conflict");
    return JSON.parse(row.record_json) as T;
  }
  listJudgments(limit = 50, offset = 0): OwnerJudgment[] {
    return this.#listDomain<OwnerJudgment>("owner_judgments", limit, offset).filter((row) =>
      this.sourceAccessAllowed(row.version_id),
    );
  }
  listWikiRevisions(limit = 50, offset = 0): WikiRevision[] {
    return this.#listDomain<WikiRevision>("wiki_revisions", limit, offset).filter((row) =>
      row.source_version_ids.every((id) => this.sourceAccessAllowed(id)),
    );
  }
  #listDomain<T>(table: "owner_judgments" | "wiki_revisions", limit: number, offset: number): T[] {
    pageBounds(limit, offset);
    return this.#budgetRows<{ record_json: string }>(
      `SELECT record_json FROM ${table} ORDER BY rowid DESC LIMIT ? OFFSET ?`,
      [limit, offset],
    ).map((row) => JSON.parse(row.record_json) as T);
  }
  readJudgment(id: string): OwnerJudgment {
    const row = this.#readDomain<OwnerJudgment>("owner_judgments", "judgment_id", id);
    this.assertSourceAccess(row.version_id);
    return row;
  }
  readWikiRevision(id: string): WikiRevision {
    const row = this.#readDomain<WikiRevision>("wiki_revisions", "revision_id", id);
    for (const version of row.source_version_ids) this.assertSourceAccess(version);
    return row;
  }

  /** PA records share the existing transaction/backup domain; never a second Wiki ledger. */
  bridgeTransaction<T>(operation: () => T): T {
    return this.#db.transaction(operation).immediate();
  }
  bridgeRecords(kind: string): Record<string, unknown>[] {
    return this.#budgetRows<{ event_json: string }>(
      "SELECT event_json FROM events WHERE json_extract(event_json,'$.aggregate_type')='pa_bridge' AND json_extract(event_json,'$.payload.decision')=? ORDER BY offset",
      [kind],
    ).map((row) => {
      const event = JSON.parse(row.event_json);
      return this.#openBridge(kind, event.aggregate_id, event.payload.record, false);
    });
  }
  /** Bounded journal lookup in the existing synchronous FULL transaction/backup domain. */
  latestBridgeRecord(kind: string, id: string): Record<string, unknown> | null {
    controlId(kind);
    bridgeKey(id);
    const row = this.#budgetRows<{ event_json: string }>(
      "SELECT event_json FROM events WHERE json_extract(event_json,'$.aggregate_type')='pa_bridge' AND json_extract(event_json,'$.payload.decision')=? AND json_extract(event_json,'$.aggregate_id')=? ORDER BY offset DESC LIMIT 1",
      [kind, id],
    )[0];
    return row ? this.#openBridge(kind, id, JSON.parse(row.event_json).payload.record, true) : null;
  }
  /** One deferred read transaction: a consistent snapshot that also works on a read-only store. */
  bridgeReadSnapshot<T>(operation: () => T): T {
    return this.#db.transaction(operation).deferred();
  }
  latestBridgeOffset(kind: string, id: string): number | null {
    controlId(kind);
    bridgeKey(id);
    const row = this.#budgetRows<{ offset: number }>(
      "SELECT offset FROM events WHERE json_extract(event_json,'$.aggregate_type')='pa_bridge' AND json_extract(event_json,'$.payload.decision')=? AND json_extract(event_json,'$.aggregate_id')=? ORDER BY offset DESC LIMIT 1",
      [kind, id],
    )[0];
    return row ? Number(row.offset) : null;
  }
  /** Latest record per key for one kind. Refuses (never truncates) above `limit`. */
  latestBridgeRecordsByKind(
    kind: string,
    limit: number,
  ): { id: string; offset: number; record: Record<string, unknown> }[] {
    controlId(kind);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("invalid_input");
    const rows = this.#budgetRows<{ aggregate: string; offset: number; event_json: string }>(
      "SELECT json_extract(event_json,'$.aggregate_id') AS aggregate, offset, event_json FROM (SELECT event_json, offset, ROW_NUMBER() OVER (PARTITION BY json_extract(event_json,'$.aggregate_id') ORDER BY offset DESC) AS n FROM events WHERE json_extract(event_json,'$.aggregate_type')='pa_bridge' AND json_extract(event_json,'$.payload.decision')=?) WHERE n=1 ORDER BY offset LIMIT ?",
      [kind, limit + 1],
    );
    if (rows.length > limit) throw new Error("journal_limit");
    return rows.map((row) => ({
      id: row.aggregate,
      offset: Number(row.offset),
      record: this.#openBridge(
        kind,
        row.aggregate,
        JSON.parse(row.event_json).payload.record,
        false,
      ),
    }));
  }
  /** A tenant's durable claim attempt; null when the tenant was never polled (or on a read-only old store). */
  claimCursor(
    user: string,
  ): { request_id: string; state: "idle" | "claiming"; updated_at: number } | null {
    return this.claimCursors().find((c) => c.user_id === user) ?? null;
  }
  claimCursors(): {
    user_id: string;
    request_id: string;
    state: "idle" | "claiming";
    updated_at: number;
  }[] {
    try {
      return this.#budgetRows<{
        user_id: string;
        request_id: string;
        state: "idle" | "claiming";
        updated_at: number;
      }>(
        "SELECT user_id, request_id, state, updated_at FROM claim_cursor ORDER BY updated_at, user_id",
        [],
      );
    } catch {
      return []; // a read-only store opened on a database that predates the table
    }
  }
  /** Overwrites the tenant's single row. Call inside bridgeTransaction when combined with journal writes. */
  setClaimCursor(user: string, request_id: string, state: "idle" | "claiming"): void {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    if (!uuid.test(user) || !uuid.test(request_id) || !["idle", "claiming"].includes(state))
      throw new Error("invalid_input");
    this.#db.run(
      "INSERT INTO claim_cursor(user_id,request_id,state,updated_at) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET request_id=excluded.request_id,state=excluded.state,updated_at=excluded.updated_at",
      [user, request_id, state, this.#now()],
    );
  }
  latestMachineStates(): Record<string, unknown>[] {
    // One bounded scan of metadata, excluding durable empty-poll records. Never materialize source/result payloads.
    const rows = this.#budgetRows<{ event_json: string }>(
      "SELECT event_json FROM (SELECT event_json, offset, ROW_NUMBER() OVER (PARTITION BY json_extract(event_json,'$.aggregate_id') ORDER BY offset DESC) AS n FROM events WHERE json_extract(event_json,'$.aggregate_type')='pa_bridge' AND json_extract(event_json,'$.payload.decision')='cloud_machine_state') WHERE n=1 AND json_extract(event_json,'$.payload.record.phase')<>'empty' ORDER BY offset LIMIT 2002",
      [],
    );
    if (rows.length > 2001) throw new Error("journal_limit");
    return rows.map((row) => JSON.parse(row.event_json).payload.record);
  }
  appendBridgeRecord(kind: string, id: string, record: object): void {
    controlId(kind);
    bridgeKey(id);
    if (Buffer.byteLength(JSON.stringify(record)) > 2 * 1024 * 1024)
      throw new Error("invalid_input");
    this.#decision("pa_bridge", id, kind, {
      record: this.#sealBridge(kind, id, record) as JsonObject,
    });
  }
  #sealBridge(kind: string, id: string, record: object): object {
    const fields = BRIDGE_SEALED_FIELDS[kind];
    const seal = activeSeal();
    if (!fields || !seal) return record;
    const user = (record as { user_id?: unknown }).user_id;
    if (typeof user !== "string") throw new SealError("seal_invalid");
    const copy: Record<string, unknown> = { ...record };
    for (const field of fields)
      if (field in copy && copy[field] !== null && copy[field] !== undefined)
        copy[field] = seal.seal(
          { table: `events:${kind}:${field}`, row_id: id },
          user,
          JSON.stringify(copy[field]),
        );
    return copy;
  }
  /** Strict reads fail on an unavailable key; bulk reads show the field as null instead. */
  #openBridge(
    kind: string,
    id: string,
    record: Record<string, unknown>,
    strict: boolean,
  ): Record<string, unknown> {
    const fields = BRIDGE_SEALED_FIELDS[kind];
    if (!fields) return record;
    let copy: Record<string, unknown> | undefined;
    for (const field of fields) {
      const value = record[field];
      if (!isSealedValue(value)) continue;
      copy ??= { ...record };
      const seal = activeSeal();
      try {
        if (!seal) throw new SealError("seal_key_unavailable");
        copy[field] = JSON.parse(
          seal.open({ table: `events:${kind}:${field}`, row_id: id }, value as string),
        );
      } catch (error) {
        if (strict) throw error;
        copy[field] = null;
      }
    }
    return copy ?? record;
  }
  sourceAccessAllowed(versionId: string): boolean {
    const key = (JSON.parse(this.#version(versionId).snapshot_json) as SourceSnapshot).source_key;
    if (!key.startsWith("pa:") && !key.startsWith("pa-machine:")) return true;
    const record = this.#budgetRows<{ event_json: string }>(
      "SELECT event_json FROM events WHERE json_extract(event_json,'$.aggregate_type')='pa_bridge' AND json_extract(event_json,'$.payload.decision')='source_access' AND json_extract(event_json,'$.payload.record.version_id')=? ORDER BY offset DESC LIMIT 1",
      [versionId],
    )[0];
    const row = record ? JSON.parse(record.event_json).payload.record : null;
    return (
      row?.allowed === true &&
      typeof row.valid_until === "string" &&
      Date.parse(row.valid_until) > this.#now()
    );
  }
  assertSourceAccess(versionId: string): void {
    if (!this.sourceAccessAllowed(versionId)) throw new Error("source_access_blocked");
  }
  validateSourceSpan(ref: SourceSpanClaimReference): void {
    exactKeys(ref, ["kind", "version_id", "normalized_text_sha256", "start", "end", "quote"]);
    if (
      ref.kind !== "source_span" ||
      !Number.isSafeInteger(ref.start) ||
      !Number.isSafeInteger(ref.end) ||
      ref.start < 0 ||
      ref.end <= ref.start
    )
      throw new Error("binding_mismatch");
    boundedText(ref.quote, 8192);
    const raw = this.readSource(ref.version_id);
    if (!raw) throw new Error("source_unavailable");
    const bytes = Buffer.from(raw.toString("utf8").replace(/\r\n?/g, "\n"));
    if (
      hashBytes(bytes) !== ref.normalized_text_sha256 ||
      ref.end > bytes.length ||
      !bytes.subarray(ref.start, ref.end).equals(Buffer.from(ref.quote))
    )
      throw new Error("binding_mismatch");
  }
  #readDomain<T>(
    table: "owner_judgments" | "wiki_revisions",
    column: "judgment_id" | "revision_id",
    id: string,
  ): T {
    controlId(id);
    const row = this.#budgetRows<{ record_json: string }>(
      `SELECT record_json FROM ${table} WHERE ${column}=?`,
      [id],
    )[0];
    if (!row) throw new Error("not_found");
    return JSON.parse(row.record_json) as T;
  }

  isPaused(): boolean {
    return (
      this.#db
        .query<{ pause_intent: number }, []>("SELECT pause_intent FROM control WHERE singleton = 1")
        .get()?.pause_intent !== 0
    );
  }
  setPaused(paused: boolean): void {
    this.#db
      .transaction(() => {
        if (this.isPaused() === paused) return;
        this.#db.run("UPDATE control SET pause_intent = ? WHERE singleton = 1", [Number(paused)]);
        this.#decision("local_control", "pause", "pause_intent", { paused });
      })
      .immediate();
  }

  jobs(versionId: string): Job[] {
    return this.#db
      .query<Job, [string]>(
        "SELECT * FROM jobs WHERE version_id = ? ORDER BY processing_revision, stage_index",
      )
      .all(versionId);
  }
  /**
   * Every version the process can read. Versions of an erased tenant (key destroyed) stay in the
   * append-only table as ciphertext and are skipped here; `erasedVersions()` lists them. A sealed row
   * with no seal installed at all is a misconfiguration, never "erased".
   */
  versions(): StoredVersion[] {
    return this.#versionRows().readable;
  }
  erasedVersions(): StoredVersion[] {
    return this.#versionRows().erased;
  }
  #versionRows() {
    const readable: StoredVersion[] = [];
    const erased: StoredVersion[] = [];
    for (const row of this.#db
      .query<StoredVersion, []>("SELECT * FROM versions ORDER BY rowid")
      .all()) {
      try {
        readable.push(this.#unsealVersion(row));
      } catch (error) {
        if (!(error instanceof SealError) || error.code !== "seal_key_unavailable" || !activeSeal())
          throw error;
        erased.push(row);
      }
    }
    return { readable, erased };
  }
  locators(canonicalId: string): string[] {
    return this.#db
      .query<{ locator: string }, [string]>(
        "SELECT locator FROM locators WHERE canonical_id = ? ORDER BY locator",
      )
      .all(canonicalId)
      .map((row) => row.locator);
  }
  events(): LedgerEvent[] {
    return this.#db
      .query<{ event_json: string }, []>("SELECT event_json FROM events ORDER BY offset")
      .all()
      .map((row) => validateLedgerEvent(JSON.parse(row.event_json)));
  }
  attempts(jobId: string): Attempt[] {
    return this.#db
      .query<Attempt, [string]>("SELECT * FROM attempts WHERE job_id = ? ORDER BY rowid")
      .all(jobId);
  }

  claim(jobId: string, options: { manual: boolean; leaseMs?: number }): Attempt | null {
    if (this.#draining) return null;
    const leaseMs = options.leaseMs ?? 5000;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error("invalid_lease");
    return this.#db
      .transaction(() => {
        const job = this.#job(jobId);
        if (
          (!options.manual && this.isPaused()) ||
          !["queued", "interrupted"].includes(job.state) ||
          (job.next_retry_at !== null && job.next_retry_at > this.#now())
        )
          return null;
        const prior = this.jobs(job.version_id).filter(
          (candidate) =>
            candidate.processing_revision === job.processing_revision &&
            candidate.stage_index < job.stage_index,
        );
        if (prior.some((candidate) => candidate.state !== "succeeded")) return null;
        if (
          this.#db
            .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM jobs WHERE state = 'running'")
            .get()?.n
        )
          return null;
        const owner = this.#db
          .query<{ worker_id: string }, []>("SELECT worker_id FROM worker WHERE singleton = 1")
          .get();
        if (owner && owner.worker_id !== this.#workerId) throw new Error("worker_instance_active");
        this.#db.run("INSERT OR IGNORE INTO worker VALUES (1, ?, ?)", [
          this.#workerId,
          this.#startup,
        ]);
        const version = this.#version(job.version_id);
        try {
          verifySnapshot(this.#snapshots, JSON.parse(version.snapshot_json) as SourceSnapshot);
        } catch {
          this.#db.run("UPDATE versions SET availability = 'unavailable' WHERE version_id = ?", [
            job.version_id,
          ]);
          this.#transition(jobId, "blocked", "dependency_unavailable");
          return null;
        }
        const inputHash = hashBytes(
          JSON.stringify([
            job.job_id,
            version.raw_sha256,
            ...prior.map((candidate) => this.#result(candidate.job_id)?.output_hash ?? null),
          ]),
        );
        if (job.latest_attempt) {
          const previous = this.#latest(job);
          try {
            const receipt = this.#receipt(previous);
            if (receipt) {
              if (receipt.input_hash !== inputHash) throw new Error("receipt_input_conflict");
              this.#db.run(
                "UPDATE attempts SET lease_token = ?, lease_until = 0 WHERE attempt_id = ?",
                [crypto.randomUUID(), previous.attempt_id],
              );
              this.#saveResult(jobId, previous, receipt.output);
              return null;
            }
          } catch {
            this.#transition(jobId, "conflict", "output_conflict");
            return null;
          }
        }
        return this.#newAttempt(job, inputHash, leaseMs);
      })
      .immediate();
  }

  heartbeat(jobId: string, token: string, leaseMs = 5000): void {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error("invalid_lease");
    this.#db
      .transaction(() => {
        const attempt = this.#fence(jobId, token);
        this.#db.run("UPDATE attempts SET heartbeat = ?, lease_until = ? WHERE attempt_id = ?", [
          this.#now(),
          this.#now() + leaseMs,
          attempt.attempt_id,
        ]);
        this.#decision("local_job", jobId, "heartbeat", { attempt_id: attempt.attempt_id });
      })
      .immediate();
  }

  /** Batch membership and limits are immutable; retries stay in their original batch. */
  createBudgetBatch(input: {
    batch_id: string;
    job_ids: readonly string[];
    max_calls: number;
    max_usd?: number;
  }): void {
    const max = usdToMicros(input.max_usd ?? 5);
    if (
      !input.batch_id.trim() ||
      !Number.isSafeInteger(input.max_calls) ||
      input.max_calls < 1 ||
      input.max_calls > 12 ||
      max < 1 ||
      max > 5_000_000 ||
      !input.job_ids.length ||
      new Set(input.job_ids).size !== input.job_ids.length
    )
      throw new Error("invalid_budget_batch");
    this.#db
      .transaction(() => {
        for (const id of input.job_ids) {
          if (!["semantic_score", "curate"].includes(this.#job(id).stage))
            throw new Error("not_external_stage");
        }
        this.#db.run("INSERT INTO budget_batches VALUES (?, ?, ?)", [
          input.batch_id,
          input.max_calls,
          max,
        ]);
        for (const id of input.job_ids)
          this.#db.run("INSERT INTO budget_jobs VALUES (?, ?)", [id, input.batch_id]);
        this.#decision("local_budget", input.batch_id, "budget_created", {
          max_calls: input.max_calls,
          max_microusd: max,
        });
      })
      .immediate();
  }

  reserveBudget(
    jobId: string,
    token: string,
    input: { batch_id: string; reserve_microusd: number },
  ): "reserved" | "duplicate" | "blocked_budget" {
    if (
      !Number.isSafeInteger(input.reserve_microusd) ||
      input.reserve_microusd <= 0 ||
      input.reserve_microusd > 1_000_000
    )
      throw new Error("invalid_budget_reservation");
    return this.#db
      .transaction(() => {
        const attempt = this.#fence(jobId, token);
        const member = this.#budgetRows<{ batch_id: string }>(
          "SELECT batch_id FROM budget_jobs WHERE job_id = ?",
          [jobId],
        )[0];
        if (member?.batch_id !== input.batch_id) throw new Error("budget_batch_mismatch");
        const existing = this.#reservation(attempt);
        if (existing) {
          if (
            existing.reserve_microusd !== input.reserve_microusd ||
            existing.batch_id !== input.batch_id
          )
            throw new Error("budget_reservation_conflict");
          return "duplicate";
        }
        if (attempt.external_sent) throw new Error("external_call_already_sent");
        const summary = this.budgetSummary(input.batch_id);
        if (
          summary.calls_consumed >= summary.max_calls ||
          summary.committed_microusd + input.reserve_microusd > summary.max_microusd
        ) {
          this.#transition(jobId, "blocked", "blocked_budget");
          return "blocked_budget";
        }
        this.#db.run("INSERT INTO budget_reservations VALUES (?, ?, ?, ?, 'pending')", [
          attempt.attempt_id,
          jobId,
          input.batch_id,
          input.reserve_microusd,
        ]);
        this.#decision("local_budget", input.batch_id, "budget_reserved", {
          job_id: jobId,
          attempt_id: attempt.attempt_id,
          reserve_microusd: input.reserve_microusd,
        });
        return "reserved";
      })
      .immediate();
  }

  budgetSummary(batchId: string): BudgetSummary {
    return this.#db.transaction(() => this.#budgetSummary(batchId))();
  }

  #budgetSummary(batchId: string): BudgetSummary {
    const batch = this.#budgetRows<{ max_calls: number; max_microusd: number }>(
      "SELECT max_calls, max_microusd FROM budget_batches WHERE batch_id = ?",
      [batchId],
    )[0];
    if (!batch) throw new Error("unknown_budget_batch");
    const rows = this.#budgetRows<{
      reserve_microusd: number;
      outcome: string;
      cost_microusd: number | null;
      cost_basis: string | null;
    }>(
      "SELECT r.reserve_microusd, r.outcome, s.cost_microusd, s.cost_basis FROM budget_reservations r LEFT JOIN budget_settlements s USING(attempt_id) WHERE r.batch_id = ?",
      [batchId],
    );
    const reported = rows.reduce((sum, row) => sum + (row.cost_microusd ?? 0), 0);
    const conservative = rows.reduce(
      (sum, row) => sum + (row.cost_microusd === null ? row.reserve_microusd : 0),
      0,
    );
    const completed = rows.filter((row) => row.outcome === "succeeded").length;
    const blocked =
      this.#budgetRows<{ n: number }>(
        "SELECT COUNT(*) AS n FROM budget_jobs b JOIN jobs j USING(job_id) WHERE b.batch_id = ? AND j.state = 'blocked' AND j.error_class = 'blocked_budget'",
        [batchId],
      )[0]?.n ?? 0;
    return {
      batch_id: batchId,
      ...batch,
      calls_consumed: rows.length,
      calls_remaining: batch.max_calls - rows.length,
      completed,
      reserved: rows.filter((row) => row.cost_microusd === null).length,
      blocked,
      reported_microusd: reported,
      reserved_microusd: conservative,
      committed_microusd: reported + conservative,
      remaining_microusd: Math.max(0, batch.max_microusd - reported - conservative),
      cost_basis:
        rows.length === 0 ||
        rows.some((row) => row.outcome === "outcome_unknown" && row.cost_basis !== "reported")
          ? "unknown"
          : rows.every((row) => row.cost_basis === "reported")
            ? "reported"
            : "estimated",
    };
  }

  /** Trusted adapter receipt only, never model output. Success is settled by saveValidatedReceipt. */
  settleBudget(
    jobId: string,
    token: string,
    input: BudgetCost & {
      status: "failed" | "outcome_unknown";
      error_class: string;
      receipt_id: string;
      raw_receipt: string;
    },
  ): "settled" | "duplicate" {
    return this.#db
      .transaction(() => {
        const attempt = this.#fence(jobId, token);
        return this.#settleBudget(
          attempt,
          input.status,
          input.receipt_id,
          input.raw_receipt,
          input,
          input.error_class,
        );
      })
      .immediate();
  }

  #reservation(attempt: Attempt) {
    return this.#budgetRows<{ batch_id: string; reserve_microusd: number; outcome: string }>(
      "SELECT * FROM budget_reservations WHERE attempt_id = ? AND job_id = ?",
      [attempt.attempt_id, attempt.job_id],
    )[0];
  }

  #budgetFailure(
    attempt: Attempt,
  ): { status: "failed" | "outcome_unknown"; error_class: string } | null {
    const row = this.#budgetRows<{ receipt_json: string }>(
      "SELECT receipt_json FROM budget_settlements WHERE attempt_id = ?",
      [attempt.attempt_id],
    )[0];
    if (!row) return null;
    const record = JSON.parse(row.receipt_json) as { status?: unknown; error_class?: unknown };
    if (
      (record.status === "failed" || record.status === "outcome_unknown") &&
      validBudgetError(record.status, record.error_class)
    )
      return { status: record.status, error_class: record.error_class };
    // Older v2 settlements lacked an error class. Keep their bytes and conservative fallback.
    return null;
  }

  #settleBudget(
    attempt: Attempt,
    status: "succeeded" | "failed" | "outcome_unknown",
    receiptId: string,
    rawReceipt: string,
    cost: BudgetCost,
    errorClass?: string,
  ): "settled" | "duplicate" {
    if (!this.#reservation(attempt) || !attempt.external_sent)
      throw new Error("budget_reservation_required");
    if (
      !receiptId.trim() ||
      !rawReceipt ||
      !["succeeded", "failed", "outcome_unknown"].includes(status) ||
      (status !== "succeeded" && !validBudgetError(status, errorClass)) ||
      (cost.cost_basis !== "reported" && cost.cost_basis !== "unknown") ||
      (cost.cost_basis === "reported"
        ? !Number.isSafeInteger(cost.cost_microusd) ||
          cost.cost_microusd === null ||
          cost.cost_microusd < 0 ||
          cost.cost_microusd > Math.floor(Number.MAX_SAFE_INTEGER / 12)
        : cost.cost_microusd !== null)
    )
      throw new Error("invalid_budget_receipt");
    const record: Record<string, string | number | null> = {
      status,
      receipt_id: receiptId,
      raw_receipt_hash: hashBytes(rawReceipt),
      cost_basis: cost.cost_basis,
      cost_microusd: cost.cost_microusd,
    };
    if (errorClass !== undefined) record.error_class = errorClass;
    const serialized = JSON.stringify(record);
    const existing = this.#budgetRows<{ receipt_json: string }>(
      "SELECT receipt_json FROM budget_settlements WHERE attempt_id = ?",
      [attempt.attempt_id],
    )[0];
    if (existing) {
      if (existing.receipt_json !== serialized) throw new Error("budget_settlement_conflict");
      return "duplicate";
    }
    this.#db.run("INSERT INTO budget_settlements VALUES (?, ?, ?, ?, ?)", [
      attempt.attempt_id,
      cost.cost_microusd,
      cost.cost_basis,
      serialized,
      this.#sealCol(
        "budget_settlements.raw_receipt",
        attempt.attempt_id,
        this.#userOfJob(attempt.job_id),
        rawReceipt,
      ),
    ]);
    this.#db.run("UPDATE budget_reservations SET outcome = ? WHERE attempt_id = ?", [
      status,
      attempt.attempt_id,
    ]);
    this.#decision("local_budget", attempt.job_id, "budget_settled", {
      attempt_id: attempt.attempt_id,
      ...record,
    });
    return "settled";
  }

  #budgetRows<T>(sql: string, params: (string | number | null)[]): T[] {
    // Finalize explicitly: Bun's bounded query cache does not own overflow statements.
    const statement = this.#db.prepare<T, (string | number | null)[]>(sql);
    try {
      return statement.all(...params);
    } finally {
      statement.finalize();
    }
  }

  /** Trusted Provider has positively reported no process creation. No receipt is fabricated. */
  blockUndispatched(jobId: string, token: string, errorClass: string): void {
    if (!["policy_denied", "input_too_large", "dependency_unavailable"].includes(errorClass))
      throw new Error("invalid_failure");
    this.#db
      .transaction(() => {
        const attempt = this.#fence(jobId, token);
        if (attempt.receipt_id || this.#budgetFailure(attempt) || !this.#reservation(attempt))
          throw new Error("invalid_undispatched_attempt");
        this.#db.run(
          "DELETE FROM budget_reservations WHERE attempt_id = ? AND outcome = 'pending'",
          [attempt.attempt_id],
        );
        this.#db.run("UPDATE attempts SET external_sent = 0 WHERE attempt_id = ?", [
          attempt.attempt_id,
        ]);
        this.#transition(jobId, "blocked", errorClass);
      })
      .immediate();
  }

  markExternalCallSent(jobId: string, token: string): void {
    this.#db
      .transaction(() => {
        const attempt = this.#fence(jobId, token);
        if (!["semantic_score", "curate"].includes(this.#job(jobId).stage))
          throw new Error("not_external_stage");
        if (!this.#reservation(attempt)) throw new Error("budget_reservation_required");
        if (attempt.external_sent) throw new Error("external_call_already_sent");
        this.#db.run("UPDATE attempts SET external_sent = 1 WHERE attempt_id = ?", [
          attempt.attempt_id,
        ]);
        this.#decision("local_job", jobId, "external_call_sent", {
          attempt_id: attempt.attempt_id,
        });
      })
      .immediate();
  }

  /** Caller must validate the stage-specific schema first (T03/T04). No Provider is invoked here. */
  saveValidatedReceipt(
    jobId: string,
    token: string,
    input: {
      receipt_id: string;
      input_hash: string;
      output: string;
      raw_receipt: string;
      validator: string;
      budget_cost?: BudgetCost;
    },
  ): "saved" | "duplicate" | "conflict" {
    return this.#db
      .transaction(() => {
        const attempt = this.#fence(jobId, token);
        if (
          input.input_hash !== attempt.input_hash ||
          !input.receipt_id.trim() ||
          !input.validator.trim() ||
          !input.raw_receipt
        )
          throw new Error("invalid_receipt");
        const saved = this.#db
          .query<Receipt, [string]>("SELECT * FROM receipts WHERE receipt_id = ?")
          .get(input.receipt_id);
        const outputHash = hashBytes(input.output);
        const rawHash = hashBytes(input.raw_receipt);
        if (
          saved &&
          (saved.job_id !== jobId ||
            saved.input_hash !== input.input_hash ||
            saved.output_hash !== outputHash ||
            saved.raw_hash !== rawHash ||
            saved.validator !== input.validator)
        ) {
          this.#transition(jobId, "conflict", "output_conflict");
          return "conflict";
        }
        if (attempt.receipt_id && attempt.receipt_id !== input.receipt_id) {
          this.#transition(jobId, "conflict", "output_conflict");
          return "conflict";
        }
        if (["semantic_score", "curate"].includes(this.#job(jobId).stage))
          this.#settleBudget(
            attempt,
            "succeeded",
            input.receipt_id,
            input.raw_receipt,
            input.budget_cost ?? { cost_basis: "unknown", cost_microusd: null },
          );
        if (!saved)
          this.#db.run("INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
            input.receipt_id,
            jobId,
            input.input_hash,
            this.#sealCol(
              "receipts.output",
              input.receipt_id,
              this.#userOfJob(jobId),
              input.output,
            ),
            outputHash,
            this.#sealCol(
              "receipts.raw_receipt",
              input.receipt_id,
              this.#userOfJob(jobId),
              input.raw_receipt,
            ),
            rawHash,
            input.validator,
          ]);
        this.#db.run("UPDATE attempts SET receipt_id = ?, output_hash = ? WHERE attempt_id = ?", [
          input.receipt_id,
          outputHash,
          attempt.attempt_id,
        ]);
        if (!saved)
          this.#decision("local_job", jobId, "receipt_saved", {
            receipt_id: input.receipt_id,
            output_hash: outputHash,
            raw_hash: rawHash,
            validator: input.validator,
          });
        return saved ? "duplicate" : "saved";
      })
      .immediate();
  }

  finish(
    jobId: string,
    token: string,
    input: { output?: string } = {},
  ): "succeeded" | "duplicate" | "conflict" {
    return this.#db
      .transaction(() => {
        const attempt = this.#fence(jobId, token, true);
        const receipt = this.#receipt(attempt);
        const job = this.#job(jobId);
        if (["semantic_score", "curate"].includes(job.stage) && !receipt)
          throw new Error("validated_receipt_required");
        const output = input.output ?? receipt?.output;
        if (output === undefined) throw new Error("output_required");
        if (receipt && output !== receipt.output) {
          this.#transition(jobId, "conflict", "output_conflict");
          return "conflict";
        }
        return this.#saveResult(jobId, attempt, output);
      })
      .immediate();
  }

  fail(
    jobId: string,
    token: string,
    state: "failed" | "blocked" | "outcome_unknown" | "conflict",
    errorClass: string,
    nextRetryAt: number | null = null,
  ): void {
    this.#db
      .transaction(() => {
        const attempt = this.#fence(jobId, token);
        if (!errorClass || (nextRetryAt !== null && !Number.isSafeInteger(nextRetryAt)))
          throw new Error("invalid_failure");
        const budgetFailure = this.#budgetFailure(attempt);
        const knownFailure = budgetFailure?.status === "failed";
        if (knownFailure && errorClass !== budgetFailure.error_class)
          throw new Error("budget_settlement_conflict");
        const unknown =
          attempt.external_sent === 1 &&
          !attempt.receipt_id &&
          !knownFailure &&
          state !== "conflict";
        this.#transition(
          jobId,
          unknown ? "outcome_unknown" : state,
          unknown ? "unknown_outcome" : errorClass,
          nextRetryAt,
        );
      })
      .immediate();
  }

  /** An explicit user action, never called automatically by claim/recovery. */
  retry(jobId: string): void {
    this.#db
      .transaction(() => {
        const job = this.#job(jobId);
        if (!["failed", "blocked", "interrupted", "outcome_unknown"].includes(job.state))
          throw new Error("retry_not_allowed");
        this.#transition(jobId, "queued", null);
      })
      .immediate();
  }

  /** Liveness evidence is mandatory: expiry alone never proves another writer is dead. */
  recoverAttempts(
    isAlive: (workerId: string, startupIdentity: string) => boolean | "unknown",
  ): void {
    this.#db
      .transaction(() => {
        const owner = this.#db
          .query<{ worker_id: string; startup_identity: string }, []>(
            "SELECT * FROM worker WHERE singleton = 1",
          )
          .get();
        if (owner && isAlive(owner.worker_id, owner.startup_identity) !== false) return;
        for (const job of this.#db
          .query<Job, []>("SELECT * FROM jobs WHERE state = 'running'")
          .all()) {
          const attempt = this.#latest(job);
          if (isAlive(attempt.worker_id, attempt.startup_identity) !== false) continue;
          this.#db.run(
            "UPDATE attempts SET lease_token = ?, lease_until = 0 WHERE attempt_id = ?",
            [crypto.randomUUID(), attempt.attempt_id],
          );
          try {
            const receipt = this.#receipt(attempt);
            if (receipt) {
              const version = this.#version(job.version_id);
              try {
                verifySnapshot(
                  this.#snapshots,
                  JSON.parse(version.snapshot_json) as SourceSnapshot,
                );
              } catch {
                this.#db.run(
                  "UPDATE versions SET availability = 'unavailable' WHERE version_id = ?",
                  [version.version_id],
                );
                this.#transition(job.job_id, "blocked", "dependency_unavailable");
                continue;
              }
              this.#saveResult(job.job_id, attempt, receipt.output);
              continue;
            }
          } catch {
            this.#transition(job.job_id, "conflict", "output_conflict");
            continue;
          }
          const budgetFailure = this.#budgetFailure(attempt);
          if (budgetFailure) {
            this.#transition(job.job_id, budgetFailure.status, budgetFailure.error_class);
            continue;
          }
          this.#transition(
            job.job_id,
            attempt.external_sent ? "outcome_unknown" : "interrupted",
            attempt.external_sent ? "unknown_outcome" : "worker_interrupted",
          );
        }
        if (owner) this.#db.run("DELETE FROM worker WHERE singleton = 1");
      })
      .immediate();
  }

  recoverSnapshots() {
    const { readable: versions, erased } = this.#versionRows();
    const inventory = classifySnapshots(
      this.#snapshots,
      new Set(
        versions.map((version) => (JSON.parse(version.snapshot_json) as SourceSnapshot).raw_path),
      ),
    );
    this.#db
      .transaction(() => {
        // Erased tenants' sources are gone by design: mark them unavailable, once and quietly.
        for (const version of erased)
          if (version.availability !== "unavailable")
            this.#db.run("UPDATE versions SET availability = 'unavailable' WHERE version_id = ?", [
              version.version_id,
            ]);
        for (const version of versions) {
          try {
            verifySnapshot(this.#snapshots, JSON.parse(version.snapshot_json) as SourceSnapshot);
          } catch {
            if (version.availability === "unavailable") continue;
            this.#db.run("UPDATE versions SET availability = 'unavailable' WHERE version_id = ?", [
              version.version_id,
            ]);
            this.#decision("local_source", version.canonical_id, "snapshot_unavailable", {
              version_id: version.version_id,
            });
          }
        }
      })
      .immediate();
    return inventory;
  }

  readSource(versionId: string): Buffer | null {
    this.assertSourceAccess(versionId);
    const version = this.#version(versionId);
    if (version.availability !== "available") return null;
    try {
      return verifySnapshot(this.#snapshots, JSON.parse(version.snapshot_json) as SourceSnapshot);
    } catch {
      this.recoverSnapshots();
      return null;
    }
  }
  readResult(jobId: string): string | null {
    const job = this.#job(jobId);
    if (job.state !== "succeeded" || this.readSource(job.version_id) === null) return null;
    const result = this.#result(jobId);
    return result && hashBytes(result.output) === result.output_hash ? result.output : null;
  }
  /** Consistent committed image from this live connection, including WAL pages. */
  serializeForBackup(databasePath: string): Buffer {
    if (this.#closed || this.#db.inTransaction || databasePath !== this.#db.filename)
      throw new Error("backup_store_mismatch");
    return this.#db.serialize();
  }

  /** Stop claims without changing the durable user pause intent. */
  beginDrain(): void {
    this.#draining = true;
  }

  close(graceful = false): void {
    if (!this.#closed) {
      if (graceful) {
        const running = this.#db
          .query<{ count: number }, [string]>(
            "SELECT count(*) AS count FROM jobs j JOIN attempts a ON a.attempt_id = j.latest_attempt WHERE j.state = 'running' AND a.worker_id = ?",
          )
          .get(this.#workerId);
        if (running?.count) throw new Error("runtime_drain_incomplete");
        this.#db.run("DELETE FROM worker WHERE worker_id = ? AND startup_identity = ?", [
          this.#workerId,
          this.#startup,
        ]);
      }
      // Closing SQLite does not prove the worker is dead; recovery must verify its identity.
      this.#db.close(true);
      this.#closed = true;
    }
  }

  #version(id: string): StoredVersion {
    const row = this.#db
      .query<StoredVersion, [string]>("SELECT * FROM versions WHERE version_id = ?")
      .get(id);
    if (!row) throw new Error("unknown_version");
    return this.#unsealVersion(row);
  }
  #unsealVersion(row: StoredVersion): StoredVersion {
    return isSealedValue(row.snapshot_json)
      ? {
          ...row,
          snapshot_json: this.#openCol("versions.snapshot_json", row.version_id, row.snapshot_json),
        }
      : row;
  }
  /** Sealing is per tenant: only a registered `pa-machine:<user>:` source has an owner to seal for. */
  /** Does the store hold any source of this tenant (so a sealed key must exist for it)? */
  hasUserData(user: string): boolean {
    return (
      this.#budgetRows<{ n: number }>(
        "SELECT 1 AS n FROM documents WHERE source_key LIKE ? LIMIT 1",
        [`pa-machine:${user}:%`],
      ).length > 0
    );
  }
  /** The tenant a version belongs to (for sealing its artifacts), or null for unsealed sources. */
  sealOwner(versionId: string): string | null {
    return this.#userOfVersion(versionId);
  }
  #userOfVersion(versionId: string): string | null {
    const row = this.#budgetRows<{ source_key: string }>(
      "SELECT d.source_key FROM versions v JOIN documents d ON d.canonical_id = v.canonical_id WHERE v.version_id = ?",
      [versionId],
    )[0];
    return row ? userOfSourceKey(row.source_key) : null;
  }
  #userOfJob(jobId: string): string | null {
    const row = this.#budgetRows<{ version_id: string }>(
      "SELECT version_id FROM jobs WHERE job_id = ?",
      [jobId],
    )[0];
    return row ? this.#userOfVersion(row.version_id) : null;
  }
  #sealCol(table: string, rowId: string, user: string | null, value: string): string {
    const seal = activeSeal();
    return seal && user ? seal.seal({ table, row_id: rowId }, user, value) : value;
  }
  #openCol(table: string, rowId: string, value: string): string {
    if (!isSealedValue(value)) return value;
    const seal = activeSeal();
    if (!seal) throw new SealError("seal_key_unavailable");
    return seal.open({ table, row_id: rowId }, value);
  }
  #job(id: string): Job {
    const row = this.#db.query<Job, [string]>("SELECT * FROM jobs WHERE job_id = ?").get(id);
    if (!row) throw new Error("unknown_job");
    return row;
  }
  #latest(job: Job): Attempt {
    const row = this.#db
      .query<Attempt, [string]>("SELECT * FROM attempts WHERE attempt_id = ?")
      .get(job.latest_attempt ?? "");
    if (!row) throw new Error("missing_attempt");
    return row;
  }
  #result(jobId: string) {
    const row = this.#db
      .query<{ output: string; output_hash: string }, [string]>(
        "SELECT * FROM results WHERE job_id = ?",
      )
      .get(jobId);
    return row ? { ...row, output: this.#openCol("results.output", jobId, row.output) } : row;
  }
  #receipt(attempt: Attempt): Receipt | null {
    if (!attempt.receipt_id) return null;
    const stored = this.#db
      .query<Receipt, [string]>("SELECT * FROM receipts WHERE receipt_id = ?")
      .get(attempt.receipt_id);
    const receipt = stored && {
      ...stored,
      output: this.#openCol("receipts.output", stored.receipt_id, stored.output),
      raw_receipt: this.#openCol("receipts.raw_receipt", stored.receipt_id, stored.raw_receipt),
    };
    if (
      !receipt ||
      receipt.job_id !== attempt.job_id ||
      receipt.input_hash !== attempt.input_hash ||
      hashBytes(receipt.output) !== receipt.output_hash ||
      hashBytes(receipt.raw_receipt) !== receipt.raw_hash ||
      receipt.output_hash !== attempt.output_hash
    )
      throw new Error("receipt_conflict");
    return receipt;
  }
  #fence(jobId: string, token: string, replay = false): Attempt {
    const job = this.#job(jobId);
    const attempt = this.#latest(job);
    if (
      attempt.lease_token !== token ||
      (job.state !== "running" && !(replay && job.state === "succeeded")) ||
      (job.state === "running" && attempt.lease_until <= this.#now())
    )
      throw new Error("stale_lease");
    return attempt;
  }
  #newAttempt(job: Job, inputHash: string, leaseMs = 5000): Attempt {
    const attempt: Attempt = {
      attempt_id: crypto.randomUUID(),
      job_id: job.job_id,
      worker_id: this.#workerId,
      startup_identity: this.#startup,
      lease_token: crypto.randomUUID(),
      lease_until: this.#now() + leaseMs,
      heartbeat: this.#now(),
      input_hash: inputHash,
      output_hash: null,
      receipt_id: null,
      external_sent: 0,
    };
    this.#db.run("INSERT INTO attempts VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0)", [
      attempt.attempt_id,
      attempt.job_id,
      attempt.worker_id,
      attempt.startup_identity,
      attempt.lease_token,
      attempt.lease_until,
      attempt.heartbeat,
      attempt.input_hash,
    ]);
    this.#db.run("UPDATE jobs SET latest_attempt = ? WHERE job_id = ?", [
      attempt.attempt_id,
      job.job_id,
    ]);
    this.#transition(job.job_id, "running", null);
    return attempt;
  }
  #saveResult(
    jobId: string,
    attempt: Attempt,
    output: string,
  ): "succeeded" | "duplicate" | "conflict" {
    const hash = hashBytes(output);
    const existing = this.#result(jobId);
    if (existing) {
      if (existing.output_hash === hash && existing.output === output) return "duplicate";
      this.#transition(jobId, "conflict", "output_conflict");
      return "conflict";
    }
    // Hashes and artifact ids are metadata; every other stage output is content.
    const metadata = /^(?:art_)?[a-f0-9]{64}$/.test(output);
    this.#db.run("INSERT INTO results VALUES (?, ?, ?)", [
      jobId,
      metadata ? output : this.#sealCol("results.output", jobId, this.#userOfJob(jobId), output),
      hash,
    ]);
    this.#db.run("UPDATE attempts SET output_hash = ? WHERE attempt_id = ?", [
      hash,
      attempt.attempt_id,
    ]);
    this.#transition(jobId, "succeeded", null);
    return "succeeded";
  }
  #schedule(canonicalId: string, versionId: string, spec: ProcessingSpec): void {
    for (const value of [spec.revision, spec.skill_version, spec.prompt_version])
      if (!value.trim() || value.length > 256) throw new Error("invalid_processing_spec");
    const configHash = hashBytes(stableConfig(spec.config));
    const existing = this.jobs(versionId).filter(
      (job) => job.processing_revision === spec.revision,
    );
    if (existing.length) {
      if (
        existing.some(
          (job) =>
            job.skill_version !== spec.skill_version ||
            job.prompt_version !== spec.prompt_version ||
            job.config_hash !== configHash,
        )
      )
        throw new Error("processing_revision_conflict");
      return;
    }
    for (const [index, stage] of STAGES.entries()) {
      const key = hashBytes(
        JSON.stringify([
          canonicalId,
          versionId,
          stage,
          spec.revision,
          spec.skill_version,
          spec.prompt_version,
          configHash,
        ]),
      );
      this.#db.run(
        "INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL, NULL, NULL)",
        [
          `job_${key}`,
          canonicalId,
          versionId,
          spec.revision,
          stage,
          index,
          spec.skill_version,
          spec.prompt_version,
          configHash,
          this.#now(),
        ],
      );
    }
    this.#decision("local_source", canonicalId, "processing_registered", {
      version_id: versionId,
      processing_revision: spec.revision,
      config_hash: configHash,
    });
  }
  #transition(
    jobId: string,
    state: JobState,
    errorClass: string | null,
    nextRetryAt: number | null = null,
  ): void {
    if (state === "outcome_unknown") {
      const job = this.#job(jobId);
      if (job.latest_attempt)
        this.#db.run(
          "UPDATE budget_reservations SET outcome = 'outcome_unknown' WHERE attempt_id = ? AND outcome = 'pending'",
          [job.latest_attempt],
        );
    }
    this.#db.run(
      "UPDATE jobs SET state = ?, updated_at = ?, error_class = ?, next_retry_at = ? WHERE job_id = ?",
      [state, this.#now(), errorClass, nextRetryAt, jobId],
    );
    this.#decision("local_job", jobId, "stage_transition", {
      state,
      error_class: errorClass,
      next_retry_at: nextRetryAt,
      latest_attempt: this.#job(jobId).latest_attempt,
    });
  }
  #decision(aggregate: string, id: string, decision: string, payload: JsonObject): void {
    this.#event("decision.accepted", aggregate, id, { decision, ...payload });
  }
  #event(
    type: CoreEventType,
    aggregate: string,
    id: string,
    payload: JsonObject,
    options: { idempotencyKey?: string; actor?: EventActor } = {},
  ): void {
    const offset =
      (this.#db.query<{ n: number }, []>("SELECT COALESCE(MAX(offset), 0) AS n FROM events").get()
        ?.n ?? 0) + 1;
    const event = validateLedgerEvent({
      event_version: 1,
      event_id: parseEventId(`evt_${ulid()}`),
      offset,
      event_type: type,
      aggregate_type: aggregate,
      aggregate_id: id,
      occurred_at: new Date(this.#now()).toISOString(),
      recorded_at: new Date(this.#now()).toISOString(),
      actor: options.actor ?? { actor_type: "system", actor_id: "local-console-store" },
      idempotency_key: options.idempotencyKey ?? `local:${crypto.randomUUID()}`,
      causation_event_id: null,
      correlation_id: `cor_${this.#workerId}`,
      payload,
    });
    this.#db.run("INSERT INTO events VALUES (?, ?, ?, ?)", [
      event.offset,
      event.event_id,
      event.idempotency_key,
      JSON.stringify(event),
    ]);
  }
  #migrateBudget(): void {
    this.#db.run(`
      CREATE TABLE budget_batches (batch_id TEXT PRIMARY KEY, max_calls INTEGER NOT NULL CHECK(max_calls BETWEEN 1 AND 12), max_microusd INTEGER NOT NULL CHECK(max_microusd BETWEEN 1 AND 5000000)) STRICT;
      CREATE TABLE budget_jobs (job_id TEXT PRIMARY KEY REFERENCES jobs(job_id), batch_id TEXT NOT NULL REFERENCES budget_batches(batch_id), UNIQUE(job_id, batch_id)) STRICT;
      CREATE UNIQUE INDEX attempts_budget_identity ON attempts(attempt_id, job_id);
      CREATE TABLE budget_reservations (attempt_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, batch_id TEXT NOT NULL, reserve_microusd INTEGER NOT NULL CHECK(reserve_microusd BETWEEN 1 AND 1000000), outcome TEXT NOT NULL CHECK(outcome IN ('pending','succeeded','failed','outcome_unknown')), FOREIGN KEY(attempt_id, job_id) REFERENCES attempts(attempt_id, job_id), FOREIGN KEY(job_id, batch_id) REFERENCES budget_jobs(job_id, batch_id)) STRICT;
      CREATE TABLE budget_settlements (attempt_id TEXT PRIMARY KEY REFERENCES budget_reservations(attempt_id), cost_microusd INTEGER CHECK(cost_microusd BETWEEN 0 AND 750599937895082), cost_basis TEXT NOT NULL CHECK(cost_basis IN ('reported','unknown')), receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json)), raw_receipt TEXT NOT NULL, CHECK((cost_basis = 'reported' AND cost_microusd IS NOT NULL) OR (cost_basis = 'unknown' AND cost_microusd IS NULL))) STRICT;
      CREATE TRIGGER budget_settlements_reject_update BEFORE UPDATE ON budget_settlements BEGIN SELECT RAISE(ABORT,'budget settlements are append-only'); END;
      CREATE TRIGGER budget_settlements_reject_delete BEFORE DELETE ON budget_settlements BEGIN SELECT RAISE(ABORT,'budget settlements are append-only'); END;
      PRAGMA user_version = 2;
    `);
    this.#decision("local_control", "schema", "schema_migrated", {
      from_version: 1,
      to_version: 2,
    });
  }

  #migrateDomain(): void {
    this.#db.run(`
      CREATE TABLE processing_inputs (version_id TEXT NOT NULL REFERENCES versions(version_id), revision TEXT NOT NULL, input_json TEXT NOT NULL CHECK(json_valid(input_json)), PRIMARY KEY(version_id, revision)) STRICT;
      CREATE TABLE owner_judgments (judgment_id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, canonical_id TEXT NOT NULL, version_id TEXT NOT NULL, artifact_id TEXT, text TEXT NOT NULL CHECK(length(trim(text)) BETWEEN 1 AND 16384), author TEXT NOT NULL CHECK(author='owner'), created_at INTEGER NOT NULL, input_json TEXT NOT NULL CHECK(json_valid(input_json)), record_json TEXT NOT NULL CHECK(json_valid(record_json)), FOREIGN KEY(version_id, canonical_id) REFERENCES versions(version_id, canonical_id)) STRICT;
      CREATE TABLE wiki_revisions (revision_id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, question TEXT NOT NULL CHECK(length(trim(question)) BETWEEN 1 AND 16384), text TEXT NOT NULL CHECK(length(trim(text)) BETWEEN 1 AND 65536), previous_revision_id TEXT REFERENCES wiki_revisions(revision_id), author TEXT NOT NULL CHECK(author='owner'), created_at INTEGER NOT NULL, content_hash TEXT NOT NULL CHECK(length(content_hash)=64), input_json TEXT NOT NULL CHECK(json_valid(input_json)), record_json TEXT NOT NULL CHECK(json_valid(record_json))) STRICT;
      CREATE INDEX wiki_question_order ON wiki_revisions(question);
      CREATE TRIGGER wiki_revision_order BEFORE INSERT ON wiki_revisions WHEN NEW.previous_revision_id IS NOT (SELECT revision_id FROM wiki_revisions WHERE question=NEW.question ORDER BY rowid DESC LIMIT 1) BEGIN SELECT RAISE(ABORT,'revision_conflict'); END;
    `);
    for (const table of ["processing_inputs", "owner_judgments", "wiki_revisions"]) {
      this.#db.run(
        `CREATE TRIGGER ${table}_reject_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'records are append-only'); END; CREATE TRIGGER ${table}_reject_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'records are append-only'); END;`,
      );
      // REPLACE deletes do not fire delete triggers on connections with recursive_triggers off.
      // Reject identity collisions before SQLite can perform its implicit delete/insert.
      const collision =
        table === "processing_inputs"
          ? "version_id=NEW.version_id AND revision=NEW.revision"
          : `${table === "owner_judgments" ? "judgment_id=NEW.judgment_id" : "revision_id=NEW.revision_id"} OR idempotency_key=NEW.idempotency_key`;
      this.#db.run(
        `CREATE TRIGGER ${table}_reject_replace BEFORE INSERT ON ${table} WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${collision}) BEGIN SELECT RAISE(ABORT,'records are append-only'); END;`,
      );
    }
    this.#decision("local_control", "schema", "schema_migrated", {
      from_version: 2,
      to_version: 3,
    });
    this.#db.run("PRAGMA user_version = 3");
  }

  #migrate(): void {
    this.#db.transaction(() => this.#migrateLocked()).immediate();
  }

  #migrateInbox(): void {
    this.#db.run(`CREATE TABLE inbox_entries (
      entry_id TEXT PRIMARY KEY, source_key TEXT NOT NULL UNIQUE,
      canonical_id TEXT REFERENCES documents(canonical_id), version_id TEXT,
      record_json TEXT NOT NULL CHECK(json_valid(record_json)), updated_at INTEGER NOT NULL CHECK(updated_at >= 0),
      FOREIGN KEY(version_id,canonical_id) REFERENCES versions(version_id,canonical_id),
      CHECK((canonical_id IS NULL AND version_id IS NULL) OR (canonical_id IS NOT NULL AND version_id IS NOT NULL)),
      CHECK(json_extract(record_json,'$.entry_id')=entry_id), CHECK(json_extract(record_json,'$.source_key')=source_key)
    ) STRICT;`);
    this.#decision("local_control", "schema", "schema_migrated", {
      from_version: 3,
      to_version: 4,
    });
    this.#db.run("PRAGMA user_version=4");
  }

  #migrateLocked(): void {
    const version =
      this.#db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
    const app =
      this.#db.query<{ application_id: number }, []>("PRAGMA application_id").get()
        ?.application_id ?? 0;
    if (version !== 0 && (![1, 2, 3, 4].includes(version) || app !== 1329744972))
      throw new Error("unsupported_store_schema");
    if (version === 4) return;
    if (version === 3) {
      this.#migrateInbox();
      return;
    }
    if (version === 2) {
      this.#migrateDomain();
      this.#migrateInbox();
      return;
    }
    if (version === 1) {
      this.#migrateBudget();
      this.#migrateDomain();
      this.#migrateInbox();
      return;
    }
    if (
      this.#db
        .query<{ n: number }, []>(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        )
        .get()?.n
    )
      throw new Error("store_requires_empty_database");
    this.#db
      .transaction(() => {
        this.#db.run(`
        CREATE TABLE documents (canonical_id TEXT PRIMARY KEY, source_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL) STRICT;
        CREATE TABLE locators (locator TEXT PRIMARY KEY, canonical_id TEXT NOT NULL REFERENCES documents(canonical_id)) STRICT;
        CREATE TABLE versions (version_id TEXT PRIMARY KEY, canonical_id TEXT NOT NULL REFERENCES documents(canonical_id), raw_sha256 TEXT NOT NULL CHECK(length(raw_sha256)=64), snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)), availability TEXT NOT NULL CHECK(availability IN ('available','unavailable')), UNIQUE(canonical_id, raw_sha256), UNIQUE(version_id, canonical_id)) STRICT;
        CREATE TABLE jobs (job_id TEXT PRIMARY KEY, canonical_id TEXT NOT NULL, version_id TEXT NOT NULL, processing_revision TEXT NOT NULL, stage TEXT NOT NULL CHECK(stage IN (${STAGES.map((stage) => `'${stage}'`).join(",")})), stage_index INTEGER NOT NULL CHECK(stage_index BETWEEN 0 AND 6), skill_version TEXT NOT NULL, prompt_version TEXT NOT NULL, config_hash TEXT NOT NULL CHECK(length(config_hash)=64), state TEXT NOT NULL CHECK(state IN (${states})), updated_at INTEGER NOT NULL, next_retry_at INTEGER, error_class TEXT, latest_attempt TEXT REFERENCES attempts(attempt_id), UNIQUE(version_id, processing_revision, stage), FOREIGN KEY(version_id, canonical_id) REFERENCES versions(version_id, canonical_id)) STRICT;
        CREATE TABLE attempts (attempt_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(job_id), worker_id TEXT NOT NULL, startup_identity TEXT NOT NULL, lease_token TEXT NOT NULL UNIQUE, lease_until INTEGER NOT NULL, heartbeat INTEGER NOT NULL, input_hash TEXT NOT NULL CHECK(length(input_hash)=64), output_hash TEXT CHECK(output_hash IS NULL OR length(output_hash)=64), receipt_id TEXT REFERENCES receipts(receipt_id), external_sent INTEGER NOT NULL CHECK(external_sent IN (0,1))) STRICT;
        CREATE TABLE receipts (receipt_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(job_id), input_hash TEXT NOT NULL, output TEXT NOT NULL, output_hash TEXT NOT NULL, raw_receipt TEXT NOT NULL, raw_hash TEXT NOT NULL, validator TEXT NOT NULL) STRICT;
        CREATE TABLE results (job_id TEXT PRIMARY KEY REFERENCES jobs(job_id), output TEXT NOT NULL, output_hash TEXT NOT NULL) STRICT;
        CREATE TABLE control (singleton INTEGER PRIMARY KEY CHECK(singleton=1), pause_intent INTEGER NOT NULL CHECK(pause_intent IN (0,1))) STRICT;
        CREATE TABLE worker (singleton INTEGER PRIMARY KEY CHECK(singleton=1), worker_id TEXT NOT NULL, startup_identity TEXT NOT NULL) STRICT;
        CREATE TABLE events (offset INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, idempotency_key TEXT NOT NULL UNIQUE, event_json TEXT NOT NULL CHECK(json_valid(event_json)), CHECK(json_extract(event_json,'$.offset')=offset), CHECK(json_extract(event_json,'$.event_id')=event_id), CHECK(json_extract(event_json,'$.idempotency_key')=idempotency_key)) STRICT;
        CREATE TRIGGER events_contiguous BEFORE INSERT ON events WHEN NEW.offset != (SELECT COALESCE(MAX(offset),0)+1 FROM events) BEGIN SELECT RAISE(ABORT,'event offset must be contiguous'); END;
        CREATE TRIGGER events_reject_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'events are append-only'); END;
        CREATE TRIGGER events_reject_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'events are append-only'); END;
        CREATE TRIGGER receipts_reject_update BEFORE UPDATE ON receipts BEGIN SELECT RAISE(ABORT,'receipts are append-only'); END;
        CREATE TRIGGER receipts_reject_delete BEFORE DELETE ON receipts BEGIN SELECT RAISE(ABORT,'receipts are append-only'); END;
        CREATE TRIGGER results_reject_update BEFORE UPDATE ON results BEGIN SELECT RAISE(ABORT,'results are create-only'); END;
        CREATE TRIGGER results_reject_delete BEFORE DELETE ON results BEGIN SELECT RAISE(ABORT,'results are create-only'); END;
        INSERT INTO control VALUES (1, 1);
        PRAGMA application_id = 1329744972;
        PRAGMA user_version = 1;
      `);
        this.#decision("local_control", "pause", "pause_intent", { paused: true });
        this.#migrateBudget();
        this.#migrateDomain();
        this.#migrateInbox();
      })
      .immediate();
  }
}

function ulid(): string {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let time = Date.now();
  let prefix = "";
  for (let i = 0; i < 10; i++) {
    prefix = alphabet[time % 32] + prefix;
    time = Math.floor(time / 32);
  }
  return (
    prefix +
    [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => alphabet[byte & 31]).join("")
  );
}
function stableConfig(value: unknown): string {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableConfig).join(",")}]`;
  if (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  )
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) => `${JSON.stringify(key)}:${stableConfig((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  throw new Error("invalid_processing_config");
}

function inboxEntryId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^inb_[a-f0-9]{64}$/.test(value))
    throw new Error("invalid_read_id");
}
function inboxError(value: unknown): void {
  if (value !== null && (typeof value !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(value)))
    throw new Error("invalid_input");
}
function inboxControlText(value: string): boolean {
  return [...value].some(
    (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
  );
}
function validateInboxRecord(record: InboxRecord): void {
  exactKeys(record, [
    "entry_id",
    "source_key",
    "locator",
    "title",
    "source_url",
    "media_type",
    "synced_at",
    "raw_sha256",
    "body_sha256",
    "observed_source_completeness",
    "canonical_id",
    "version_id",
    "state",
    "error_class",
  ]);
  inboxEntryId(record.entry_id);
  boundedText(record.title, 2000);
  boundedText(record.media_type, 128);
  boundedText(record.synced_at, 128);
  boundedText(record.locator, 4096);
  if (
    record.source_key !== `ima:${record.entry_id.slice(4)}` ||
    !path.isAbsolute(record.locator) ||
    path.normalize(record.locator) !== record.locator ||
    inboxControlText(record.locator) ||
    !Number.isFinite(Date.parse(record.synced_at)) ||
    !/^[a-f0-9]{64}$/.test(record.raw_sha256) ||
    !/^[a-f0-9]{64}$/.test(record.body_sha256) ||
    !["partial", "unknown"].includes(record.observed_source_completeness) ||
    !["captured", "missing_body", "unsupported", "failed"].includes(record.state)
  )
    throw new Error("invalid_input");
  if (record.source_url !== null) {
    boundedText(record.source_url, 8192);
    try {
      const url = new URL(record.source_url);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password)
        throw new Error();
    } catch {
      throw new Error("invalid_input");
    }
  }
  inboxError(record.error_class);
  if (
    (record.canonical_id === null) !== (record.version_id === null) ||
    (record.state === "captured" && (record.version_id === null || record.error_class !== null)) ||
    (record.state !== "captured" && record.error_class === null)
  )
    throw new Error("invalid_input");
  if (record.canonical_id !== null) parseCanonicalId(record.canonical_id);
  if (record.version_id !== null) checkReadId(record.version_id, "version");
}
function validateInboxScan(status: InboxScanStatus): void {
  exactKeys(status, [
    "configured",
    "state",
    "last_scan_at",
    "error_class",
    "discovered",
    "imported",
    "unchanged",
    "waiting_stable",
    "excluded",
    "failed",
    "issues",
  ]);
  if (
    typeof status.configured !== "boolean" ||
    !["idle", "running", "succeeded", "failed"].includes(status.state) ||
    (status.last_scan_at !== null &&
      (!Number.isSafeInteger(status.last_scan_at) || status.last_scan_at < 0))
  )
    throw new Error("invalid_input");
  inboxError(status.error_class);
  for (const field of [
    "discovered",
    "imported",
    "unchanged",
    "waiting_stable",
    "excluded",
    "failed",
  ] as const)
    if (!Number.isSafeInteger(status[field]) || status[field] < 0 || status[field] > 1_000_000)
      throw new Error("invalid_input");
  if (!Array.isArray(status.issues) || status.issues.length > 100) throw new Error("invalid_input");
  for (const issue of status.issues) {
    exactKeys(issue, ["filename", "error_class"]);
    boundedText(issue.filename, 512);
    if (
      /[\\/]/.test(issue.filename) ||
      inboxControlText(issue.filename) ||
      [".", ".."].includes(issue.filename)
    )
      throw new Error("invalid_input");
    inboxError(issue.error_class);
    if (issue.error_class === null) throw new Error("invalid_input");
  }
}

/** Convert configuration dollars exactly; SQLite stores only integer microdollars. */
function usdToMicros(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0 || usd > 5) throw new Error("invalid_budget_batch");
  const micros = Math.round(usd * 1_000_000);
  if (micros / 1_000_000 !== usd) throw new Error("invalid_budget_batch");
  return micros;
}

function checkReadId(id: string, kind?: "version"): void {
  if (
    typeof id !== "string" ||
    !(
      kind === "version"
        ? /^ver_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
        : /^(?:cnt_[0-9A-HJKMNP-TV-Z]{26}|ver_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|art_[a-f0-9]{64})$/
    ).test(id)
  )
    throw new Error("invalid_read_id");
}

function pageBounds(limit: number, offset: number): void {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 1_000_000
  )
    throw new Error("invalid_input");
}
function safeJob(job: Job): SafeJob {
  const { latest_attempt: _, config_hash: __, ...safe } = job;
  // Error strings are written by adapters too; only expose known machine categories.
  const allowed = [
    "auth_required",
    "quota_exceeded",
    "policy_denied",
    "input_too_large",
    "timeout",
    "invalid_json",
    "invalid_schema",
    "evidence_mismatch",
    "source_changed",
    "output_conflict",
    "dependency_unavailable",
    "unknown_outcome",
    "blocked_budget",
    "export_disabled",
    "export_failed",
    "package_drift",
    "invalid_source",
  ];
  const label = (value: string) => (/^[A-Za-z0-9_.-]{1,128}$/.test(value) ? value : "unavailable");
  return {
    ...safe,
    processing_revision: label(job.processing_revision),
    skill_version: label(job.skill_version),
    prompt_version: label(job.prompt_version),
    error_class:
      job.error_class === null
        ? null
        : allowed.includes(job.error_class)
          ? job.error_class
          : "dependency_unavailable",
  };
}
