import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import path from "node:path";

import { type CanonicalId, parseCanonicalId } from "../domain/canonical-identity.ts";
import {
  type EventId,
  type EventLedger,
  type JsonValue,
  type LedgerEvent,
  parseEventId,
  type Sha256Checksum,
} from "../domain/event-ledger.ts";

export interface SQLiteTemporalProjectionOptions {
  readonly path: string;
  readonly readBatchSize?: number;
}

export interface TemporalProjectionCheckpoint {
  readonly projection_version: 1;
  readonly last_offset: number;
  readonly event_count: number;
  readonly assertion_count: number;
  readonly projection_checksum: Sha256Checksum;
}

export interface TemporalEvidence {
  readonly event_id: EventId;
  readonly canonical_id: CanonicalId;
  readonly path: string;
  readonly anchor: string;
}

export interface TemporalAssertion {
  readonly assertion_event_id: EventId;
  readonly subject_canonical_id: CanonicalId;
  readonly predicate: string;
  readonly value: JsonValue;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly evidence: TemporalEvidence;
}

export interface TemporalAsOfQuery {
  readonly subjectCanonicalId: CanonicalId;
  readonly predicate: string;
  readonly asOf: string;
  readonly requiredEventOffset: number;
}

export interface TemporalSupersedeDraft {
  readonly priorAssertionEventId: EventId;
  readonly subjectCanonicalId: CanonicalId;
  readonly predicate: string;
  readonly value: JsonValue;
  readonly validFrom: string;
  readonly reason: string;
  readonly evidence: {
    readonly canonicalId: CanonicalId;
    readonly path: string;
    readonly anchor: string;
  };
}

export interface TemporalQueryResult {
  readonly schema_version: "osborn-timeline-v1";
  readonly state: "empty" | "stale" | "supported";
  readonly subject_canonical_id: CanonicalId;
  readonly predicate: string;
  readonly as_of: string;
  readonly required_event_offset: number;
  readonly projection_offset: number | null;
  readonly assertions: readonly TemporalAssertion[];
  readonly gaps: readonly string[];
}

export type TemporalProjectionErrorCode =
  | "invalid_database_path"
  | "invalid_ledger_stream"
  | "invalid_query"
  | "invalid_temporal_event"
  | "invalid_projection_state"
  | "unsupported_schema_version";

export class TemporalProjectionError extends Error {
  constructor(
    readonly code: TemporalProjectionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TemporalProjectionError";
  }
}

interface AssertionRecord extends TemporalAssertion {
  readonly opened_offset: number;
  readonly closed_offset: number | null;
}

interface AssertionRow {
  readonly assertion_event_id: string;
  readonly subject_canonical_id: string;
  readonly predicate: string;
  readonly value_json: string;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly evidence_event_id: string;
  readonly evidence_canonical_id: string;
  readonly evidence_path: string;
  readonly evidence_anchor: string;
  readonly opened_offset: number;
  readonly closed_offset: number | null;
}

interface CheckpointRow {
  readonly projection_version: number;
  readonly last_offset: number;
  readonly event_count: number;
  readonly assertion_count: number;
  readonly projection_checksum: string;
}

interface VersionRow {
  readonly user_version: number;
}

const schemaVersion = 1;
const defaultReadBatchSize = 1_000;
const checksumPattern = /^sha256:[0-9a-f]{64}$/;
const predicatePattern = /^[a-z][a-z0-9_.-]{0,127}$/;
const anchorPattern = /^L(?:0|[1-9][0-9]*)-L(?:0|[1-9][0-9]*)$/;
const utcTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export class SQLiteTemporalProjection {
  readonly #database: Database;
  readonly #readBatchSize: number;

  constructor(options: SQLiteTemporalProjectionOptions) {
    assertDatabasePath(options.path);
    const readBatchSize = options.readBatchSize ?? defaultReadBatchSize;
    if (!Number.isSafeInteger(readBatchSize) || readBatchSize < 1 || readBatchSize > 10_000) {
      throw new TemporalProjectionError(
        "invalid_projection_state",
        "readBatchSize must be an integer between 1 and 10000.",
      );
    }
    this.#database = new Database(options.path, {
      create: true,
      readwrite: true,
      safeIntegers: false,
      strict: true,
    });
    this.#readBatchSize = readBatchSize;
    this.#configureAndMigrate();
  }

  async rebuild(ledger: EventLedger): Promise<TemporalProjectionCheckpoint> {
    const head = await ledger.getHead();
    if (
      !Number.isSafeInteger(head.event_count) ||
      !Number.isSafeInteger(head.last_offset) ||
      head.event_count < 0 ||
      head.last_offset < 0 ||
      head.event_count !== head.last_offset
    ) {
      throw new TemporalProjectionError(
        "invalid_ledger_stream",
        "Temporal rebuild requires a continuous ledger whose event count equals its last offset.",
      );
    }
    const events = await this.#readLedgerSnapshot(ledger, head.last_offset);
    const assertions = projectTemporalAssertions(events);
    const checkpoint = checkpointFor(assertions, head.last_offset, events.length);
    this.#replaceProjection(assertions, checkpoint);
    return checkpoint;
  }

  queryAsOf(input: TemporalAsOfQuery): TemporalQueryResult {
    let subjectCanonicalId: CanonicalId;
    try {
      subjectCanonicalId = parseCanonicalId(input.subjectCanonicalId);
    } catch {
      throw new TemporalProjectionError("invalid_query", "Timeline subject is invalid.");
    }
    if (!predicatePattern.test(input.predicate)) {
      throw new TemporalProjectionError("invalid_query", "Timeline predicate is invalid.");
    }
    if (!Number.isSafeInteger(input.requiredEventOffset) || input.requiredEventOffset < 0) {
      throw new TemporalProjectionError(
        "invalid_query",
        "Timeline required event offset is invalid.",
      );
    }
    const asOf = normalizeUtcTimestamp(input.asOf, "Timeline as-of timestamp is invalid.");
    const checkpoint = this.readCheckpoint();
    const base = {
      schema_version: "osborn-timeline-v1" as const,
      subject_canonical_id: subjectCanonicalId,
      predicate: input.predicate,
      as_of: asOf,
      required_event_offset: input.requiredEventOffset,
      projection_offset: checkpoint?.last_offset ?? null,
    };
    if (!checkpoint || checkpoint.last_offset !== input.requiredEventOffset) {
      return {
        ...base,
        state: "stale",
        assertions: [],
        gaps: ["Temporal projection offset does not match the required event offset; rebuild it."],
      };
    }
    const rows = this.#database
      .query<AssertionRow, [string, string, string, string]>(
        `SELECT assertion_event_id, subject_canonical_id, predicate, value_json,
                valid_from, valid_to, evidence_event_id, evidence_canonical_id,
                evidence_path, evidence_anchor, opened_offset, closed_offset
         FROM temporal_assertions
         WHERE subject_canonical_id = ? AND predicate = ?
           AND valid_from <= ? AND (valid_to IS NULL OR valid_to > ?)
         ORDER BY valid_from ASC, assertion_event_id ASC`,
      )
      .all(subjectCanonicalId, input.predicate, asOf, asOf);
    const assertions = rows.map(assertionFromRow).map(toPublicAssertion);
    return {
      ...base,
      state: assertions.length > 0 ? "supported" : "empty",
      assertions,
      gaps:
        assertions.length > 0
          ? []
          : ["No temporal assertion supports this subject and predicate at the requested time."],
    };
  }

  readCheckpoint(): TemporalProjectionCheckpoint | null {
    const row = this.#database
      .query<CheckpointRow, []>(
        `SELECT projection_version, last_offset, event_count, assertion_count,
                projection_checksum
         FROM temporal_projection_state WHERE singleton = 1`,
      )
      .get();
    if (!row) return null;
    if (
      row.projection_version !== 1 ||
      !Number.isSafeInteger(row.last_offset) ||
      !Number.isSafeInteger(row.event_count) ||
      !Number.isSafeInteger(row.assertion_count) ||
      row.last_offset < 0 ||
      row.event_count !== row.last_offset ||
      row.assertion_count < 0 ||
      !checksumPattern.test(row.projection_checksum)
    ) {
      throw new TemporalProjectionError(
        "invalid_projection_state",
        "Temporal projection checkpoint is invalid.",
      );
    }
    const assertions = this.#readAllAssertions();
    assertNoOverlaps(assertions);
    if (
      assertions.length !== row.assertion_count ||
      checksumAssertions(assertions) !== row.projection_checksum
    ) {
      throw new TemporalProjectionError(
        "invalid_projection_state",
        "Temporal rows do not match their projection checkpoint.",
      );
    }
    return {
      projection_version: 1,
      last_offset: row.last_offset,
      event_count: row.event_count,
      assertion_count: row.assertion_count,
      projection_checksum: row.projection_checksum as Sha256Checksum,
    };
  }

  readAssertionByEventId(assertionEventId: EventId): TemporalAssertion | null {
    let parsedEventId: EventId;
    try {
      parsedEventId = parseEventId(assertionEventId);
    } catch {
      throw new TemporalProjectionError("invalid_query", "Assertion event ID is invalid.");
    }
    const row = this.#database
      .query<AssertionRow, [string]>(
        `SELECT assertion_event_id, subject_canonical_id, predicate, value_json,
                valid_from, valid_to, evidence_event_id, evidence_canonical_id,
                evidence_path, evidence_anchor, opened_offset, closed_offset
         FROM temporal_assertions WHERE assertion_event_id = ? LIMIT 1`,
      )
      .get(parsedEventId);
    return row ? toPublicAssertion(assertionFromRow(row)) : null;
  }

  close(): void {
    this.#database.close(true);
  }

  async #readLedgerSnapshot(ledger: EventLedger, lastOffset: number): Promise<LedgerEvent[]> {
    const events: LedgerEvent[] = [];
    let afterOffset = 0;
    while (afterOffset < lastOffset) {
      const batch = await ledger.readAfter(
        afterOffset,
        Math.min(this.#readBatchSize, lastOffset - afterOffset),
      );
      if (batch.length === 0) {
        throw new TemporalProjectionError(
          "invalid_ledger_stream",
          `Ledger ended before expected offset ${afterOffset + 1}.`,
        );
      }
      for (const event of batch) {
        const expectedOffset = events.length + 1;
        if (event.offset !== expectedOffset || event.offset > lastOffset) {
          throw new TemporalProjectionError(
            "invalid_ledger_stream",
            `Expected ledger offset ${expectedOffset}, received ${event.offset}.`,
          );
        }
        events.push(event);
      }
      afterOffset = events.at(-1)?.offset ?? afterOffset;
    }
    if (events.length !== lastOffset) {
      throw new TemporalProjectionError(
        "invalid_ledger_stream",
        "Temporal rebuild did not receive the complete ledger snapshot.",
      );
    }
    return events;
  }

  #replaceProjection(
    assertions: readonly AssertionRecord[],
    checkpoint: TemporalProjectionCheckpoint,
  ): void {
    const replace = this.#database.transaction(() => {
      this.#database.run("DELETE FROM temporal_assertions");
      this.#database.run("DELETE FROM temporal_projection_state");
      const insert = this.#database.prepare(
        `INSERT INTO temporal_assertions (
           assertion_event_id, subject_canonical_id, predicate, value_json,
           valid_from, valid_to, evidence_event_id, evidence_canonical_id,
           evidence_path, evidence_anchor, opened_offset, closed_offset
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      try {
        for (const assertion of assertions) {
          insert.run(
            assertion.assertion_event_id,
            assertion.subject_canonical_id,
            assertion.predicate,
            canonicalJson(assertion.value),
            assertion.valid_from,
            assertion.valid_to,
            assertion.evidence.event_id,
            assertion.evidence.canonical_id,
            assertion.evidence.path,
            assertion.evidence.anchor,
            assertion.opened_offset,
            assertion.closed_offset,
          );
        }
      } finally {
        insert.finalize();
      }
      this.#database.run(
        `INSERT INTO temporal_projection_state (
           singleton, projection_version, last_offset, event_count,
           assertion_count, projection_checksum
         ) VALUES (1, ?, ?, ?, ?, ?)`,
        [
          checkpoint.projection_version,
          checkpoint.last_offset,
          checkpoint.event_count,
          checkpoint.assertion_count,
          checkpoint.projection_checksum,
        ],
      );
    });
    replace.immediate();
  }

  #readAllAssertions(): AssertionRecord[] {
    return this.#database
      .query<AssertionRow, []>(
        `SELECT assertion_event_id, subject_canonical_id, predicate, value_json,
                valid_from, valid_to, evidence_event_id, evidence_canonical_id,
                evidence_path, evidence_anchor, opened_offset, closed_offset
         FROM temporal_assertions
         ORDER BY subject_canonical_id, predicate, valid_from, assertion_event_id`,
      )
      .all()
      .map(assertionFromRow);
  }

  #configureAndMigrate(): void {
    this.#database.run("PRAGMA foreign_keys = ON");
    this.#database.run("PRAGMA busy_timeout = 5000");
    this.#database.run("PRAGMA synchronous = FULL");
    if (this.#database.filename !== ":memory:") this.#database.run("PRAGMA journal_mode = WAL");
    const version =
      this.#database.query<VersionRow, []>("PRAGMA user_version").get()?.user_version ?? 0;
    if (version > schemaVersion) {
      throw new TemporalProjectionError(
        "unsupported_schema_version",
        `Temporal projection schema ${version} is newer than supported schema ${schemaVersion}.`,
      );
    }
    if (version < schemaVersion) {
      this.#database.run(`
        CREATE TABLE IF NOT EXISTS temporal_assertions (
          assertion_event_id TEXT PRIMARY KEY,
          subject_canonical_id TEXT NOT NULL,
          predicate TEXT NOT NULL,
          value_json TEXT NOT NULL CHECK (json_valid(value_json)),
          valid_from TEXT NOT NULL,
          valid_to TEXT,
          evidence_event_id TEXT NOT NULL,
          evidence_canonical_id TEXT NOT NULL,
          evidence_path TEXT NOT NULL,
          evidence_anchor TEXT NOT NULL,
          opened_offset INTEGER NOT NULL,
          closed_offset INTEGER,
          CHECK (valid_to IS NULL OR valid_to > valid_from),
          CHECK (opened_offset >= 1),
          CHECK (closed_offset IS NULL OR closed_offset > opened_offset)
        ) STRICT
      `);
      this.#database.run(`
        CREATE INDEX IF NOT EXISTS temporal_assertions_as_of
        ON temporal_assertions(subject_canonical_id, predicate, valid_from, valid_to)
      `);
      this.#database.run(`
        CREATE TABLE IF NOT EXISTS temporal_projection_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          projection_version INTEGER NOT NULL,
          last_offset INTEGER NOT NULL,
          event_count INTEGER NOT NULL,
          assertion_count INTEGER NOT NULL,
          projection_checksum TEXT NOT NULL
        ) STRICT
      `);
      this.#database.run(`PRAGMA user_version = ${schemaVersion}`);
    }
  }
}

export function defineTemporalSupersedePayload(draft: TemporalSupersedeDraft): {
  readonly temporal_supersede: {
    readonly prior_assertion_event_id: EventId;
    readonly subject_canonical_id: CanonicalId;
    readonly predicate: string;
    readonly value: JsonValue;
    readonly valid_from: string;
    readonly reason: string;
    readonly evidence: {
      readonly canonical_id: CanonicalId;
      readonly path: string;
      readonly anchor: string;
    };
  };
} {
  if (!draft?.evidence) {
    throw invalidTemporal("Temporal supersede draft is invalid.");
  }
  let priorAssertionEventId: EventId;
  let subjectCanonicalId: CanonicalId;
  let evidenceCanonicalId: CanonicalId;
  try {
    priorAssertionEventId = parseEventId(draft.priorAssertionEventId);
    subjectCanonicalId = parseCanonicalId(draft.subjectCanonicalId);
    evidenceCanonicalId = parseCanonicalId(draft.evidence.canonicalId);
  } catch {
    throw invalidTemporal("Temporal supersede contains an invalid event or canonical ID.");
  }
  if (!predicatePattern.test(draft.predicate)) {
    throw invalidTemporal("Temporal supersede predicate is invalid.");
  }
  canonicalJson(draft.value);
  const validFrom = normalizeUtcTimestamp(
    draft.validFrom,
    "Temporal supersede valid_from is invalid.",
  );
  const evidencePath = requireSafePath(draft.evidence.path);
  if (!anchorPattern.test(draft.evidence.anchor)) {
    throw invalidTemporal("Temporal supersede evidence anchor is invalid.");
  }
  if (
    typeof draft.reason !== "string" ||
    draft.reason.trim() !== draft.reason ||
    draft.reason.length < 1 ||
    draft.reason.length > 500 ||
    draft.reason.includes("\u0000")
  ) {
    throw invalidTemporal("Temporal supersede reason is invalid.");
  }
  return {
    temporal_supersede: {
      prior_assertion_event_id: priorAssertionEventId,
      subject_canonical_id: subjectCanonicalId,
      predicate: draft.predicate,
      value: draft.value,
      valid_from: validFrom,
      reason: draft.reason,
      evidence: {
        canonical_id: evidenceCanonicalId,
        path: evidencePath,
        anchor: draft.evidence.anchor,
      },
    },
  };
}

function projectTemporalAssertions(events: readonly LedgerEvent[]): AssertionRecord[] {
  const assertions = new Map<EventId, AssertionRecord>();
  for (const [index, event] of events.entries()) {
    if (event.offset !== index + 1) {
      throw new TemporalProjectionError(
        "invalid_ledger_stream",
        `Expected event offset ${index + 1}, received ${event.offset}.`,
      );
    }
    if (
      event.event_type === "decision.accepted" &&
      event.payload.temporal_assertion !== undefined
    ) {
      const assertion = parseAcceptedAssertion(event);
      if (assertions.has(assertion.assertion_event_id)) {
        throw invalidTemporal("Duplicate temporal assertion event ID.");
      }
      assertions.set(assertion.assertion_event_id, assertion);
    } else if (
      event.event_type === "decision.reversed" &&
      event.payload.temporal_reversal !== undefined
    ) {
      const reversal = parseReversal(event);
      const current = assertions.get(reversal.assertionEventId);
      if (!current) throw invalidTemporal("Temporal reversal references an unknown assertion.");
      if (current.subject_canonical_id !== event.aggregate_id) {
        throw invalidTemporal("Temporal reversal aggregate does not match its assertion subject.");
      }
      if (current.valid_to !== null || reversal.validTo <= current.valid_from) {
        throw invalidTemporal("Temporal reversal would close an invalid interval.");
      }
      assertions.set(current.assertion_event_id, {
        ...current,
        valid_to: reversal.validTo,
        closed_offset: event.offset,
      });
    } else if (
      event.event_type === "supersede.accepted" &&
      event.payload.temporal_supersede !== undefined
    ) {
      const supersede = parseSupersede(event);
      const current = assertions.get(supersede.priorAssertionEventId);
      if (!current) throw invalidTemporal("Temporal supersede references an unknown assertion.");
      if (
        current.valid_to !== null ||
        current.subject_canonical_id !== supersede.next.subject_canonical_id ||
        current.predicate !== supersede.next.predicate ||
        supersede.next.valid_from <= current.valid_from
      ) {
        throw invalidTemporal("Temporal supersede does not form a valid close/open transition.");
      }
      assertions.set(current.assertion_event_id, {
        ...current,
        valid_to: supersede.next.valid_from,
        closed_offset: event.offset,
      });
      assertions.set(supersede.next.assertion_event_id, supersede.next);
    }
  }
  const normalized = [...assertions.values()].sort(compareAssertions);
  assertNoOverlaps(normalized);
  return normalized;
}

function parseSupersede(event: LedgerEvent): {
  readonly priorAssertionEventId: EventId;
  readonly next: AssertionRecord;
} {
  assertOnlyKeys(event.payload, ["temporal_supersede"]);
  const raw = requireRecord(event.payload.temporal_supersede, "temporal_supersede");
  assertOnlyKeys(raw, [
    "prior_assertion_event_id",
    "subject_canonical_id",
    "predicate",
    "value",
    "valid_from",
    "reason",
    "evidence",
  ]);
  let priorAssertionEventId: EventId;
  try {
    priorAssertionEventId = parseEventId(
      requireString(raw.prior_assertion_event_id, "prior_assertion_event_id"),
    );
  } catch {
    throw invalidTemporal("Temporal supersede prior assertion event ID is invalid.");
  }
  const draft = defineTemporalSupersedePayload({
    priorAssertionEventId,
    subjectCanonicalId: requireCanonicalId(raw.subject_canonical_id, "subject_canonical_id"),
    predicate: requireString(raw.predicate, "predicate"),
    value: raw.value as JsonValue,
    validFrom: requireString(raw.valid_from, "valid_from"),
    reason: requireString(raw.reason, "reason"),
    evidence: {
      canonicalId: requireCanonicalId(
        requireRecord(raw.evidence, "evidence").canonical_id,
        "evidence canonical_id",
      ),
      path: requireString(requireRecord(raw.evidence, "evidence").path, "evidence path"),
      anchor: requireString(requireRecord(raw.evidence, "evidence").anchor, "evidence anchor"),
    },
  }).temporal_supersede;
  assertOnlyKeys(requireRecord(raw.evidence, "evidence"), ["canonical_id", "path", "anchor"]);
  if (
    event.aggregate_type !== "decision" ||
    event.aggregate_id !== draft.subject_canonical_id ||
    event.causation_event_id !== priorAssertionEventId
  ) {
    throw invalidTemporal("Temporal supersede event envelope is inconsistent.");
  }
  return {
    priorAssertionEventId,
    next: {
      assertion_event_id: event.event_id,
      subject_canonical_id: draft.subject_canonical_id,
      predicate: draft.predicate,
      value: draft.value,
      valid_from: draft.valid_from,
      valid_to: null,
      evidence: {
        event_id: event.event_id,
        canonical_id: draft.evidence.canonical_id,
        path: draft.evidence.path,
        anchor: draft.evidence.anchor,
      },
      opened_offset: event.offset,
      closed_offset: null,
    },
  };
}

function parseAcceptedAssertion(event: LedgerEvent): AssertionRecord {
  assertOnlyKeys(event.payload, ["temporal_assertion"]);
  const raw = requireRecord(event.payload.temporal_assertion, "temporal_assertion");
  assertOnlyKeys(raw, ["subject_canonical_id", "predicate", "value", "valid_from", "evidence"]);
  const subject = requireCanonicalId(raw.subject_canonical_id, "subject_canonical_id");
  if (event.aggregate_type !== "decision" || event.aggregate_id !== subject) {
    throw invalidTemporal("Temporal assertion aggregate does not match its subject.");
  }
  const predicate = requireString(raw.predicate, "predicate");
  if (!predicatePattern.test(predicate)) throw invalidTemporal("Temporal predicate is invalid.");
  if (raw.value === undefined) throw invalidTemporal("Temporal value is required.");
  canonicalJson(raw.value);
  const validFrom = normalizeUtcTimestamp(
    requireString(raw.valid_from, "valid_from"),
    "Temporal valid_from is invalid.",
  );
  const evidence = requireRecord(raw.evidence, "evidence");
  assertOnlyKeys(evidence, ["canonical_id", "path", "anchor"]);
  const evidenceCanonicalId = requireCanonicalId(evidence.canonical_id, "evidence canonical_id");
  const evidencePath = requireSafePath(evidence.path);
  const anchor = requireString(evidence.anchor, "evidence anchor");
  if (!anchorPattern.test(anchor)) throw invalidTemporal("Temporal evidence anchor is invalid.");
  return {
    assertion_event_id: event.event_id,
    subject_canonical_id: subject,
    predicate,
    value: raw.value,
    valid_from: validFrom,
    valid_to: null,
    evidence: {
      event_id: event.event_id,
      canonical_id: evidenceCanonicalId,
      path: evidencePath,
      anchor,
    },
    opened_offset: event.offset,
    closed_offset: null,
  };
}

function parseReversal(event: LedgerEvent): {
  readonly assertionEventId: EventId;
  readonly validTo: string;
} {
  assertOnlyKeys(event.payload, ["temporal_reversal"]);
  const raw = requireRecord(event.payload.temporal_reversal, "temporal_reversal");
  assertOnlyKeys(raw, ["assertion_event_id", "valid_to"]);
  let assertionEventId: EventId;
  try {
    assertionEventId = parseEventId(requireString(raw.assertion_event_id, "assertion_event_id"));
  } catch {
    throw invalidTemporal("Temporal reversal assertion_event_id is invalid.");
  }
  return {
    assertionEventId,
    validTo: normalizeUtcTimestamp(
      requireString(raw.valid_to, "valid_to"),
      "Temporal valid_to is invalid.",
    ),
  };
}

function assertNoOverlaps(assertions: readonly AssertionRecord[]): void {
  const previousByKey = new Map<string, AssertionRecord>();
  for (const assertion of assertions) {
    const key = `${assertion.subject_canonical_id}\u0000${assertion.predicate}`;
    const previous = previousByKey.get(key);
    if (previous && (previous.valid_to === null || previous.valid_to > assertion.valid_from)) {
      throw invalidTemporal("Temporal assertions overlap for one subject and predicate.");
    }
    previousByKey.set(key, assertion);
  }
}

function checkpointFor(
  assertions: readonly AssertionRecord[],
  lastOffset: number,
  eventCount: number,
): TemporalProjectionCheckpoint {
  return {
    projection_version: 1,
    last_offset: lastOffset,
    event_count: eventCount,
    assertion_count: assertions.length,
    projection_checksum: checksumAssertions(assertions),
  };
}

function checksumAssertions(assertions: readonly AssertionRecord[]): Sha256Checksum {
  const normalized = [...assertions].sort(compareAssertions).map((assertion) => ({
    assertion_event_id: assertion.assertion_event_id,
    subject_canonical_id: assertion.subject_canonical_id,
    predicate: assertion.predicate,
    value: assertion.value,
    valid_from: assertion.valid_from,
    valid_to: assertion.valid_to,
    evidence: assertion.evidence,
    opened_offset: assertion.opened_offset,
    closed_offset: assertion.closed_offset,
  }));
  return `sha256:${createHash("sha256").update(canonicalJson(normalized)).digest("hex")}`;
}

function assertionFromRow(row: AssertionRow): AssertionRecord {
  let value: JsonValue;
  try {
    value = JSON.parse(row.value_json) as JsonValue;
    canonicalJson(value);
  } catch {
    throw new TemporalProjectionError(
      "invalid_projection_state",
      "Temporal assertion value JSON is invalid.",
    );
  }
  try {
    const assertion: AssertionRecord = {
      assertion_event_id: parseEventId(row.assertion_event_id),
      subject_canonical_id: parseCanonicalId(row.subject_canonical_id),
      predicate: row.predicate,
      value,
      valid_from: normalizeUtcTimestamp(row.valid_from, "Stored valid_from is invalid."),
      valid_to:
        row.valid_to === null
          ? null
          : normalizeUtcTimestamp(row.valid_to, "Stored valid_to is invalid."),
      evidence: {
        event_id: parseEventId(row.evidence_event_id),
        canonical_id: parseCanonicalId(row.evidence_canonical_id),
        path: requireSafePath(row.evidence_path),
        anchor: row.evidence_anchor,
      },
      opened_offset: row.opened_offset,
      closed_offset: row.closed_offset,
    };
    if (
      !predicatePattern.test(assertion.predicate) ||
      !anchorPattern.test(assertion.evidence.anchor) ||
      !Number.isSafeInteger(assertion.opened_offset) ||
      assertion.opened_offset < 1 ||
      (assertion.closed_offset !== null &&
        (!Number.isSafeInteger(assertion.closed_offset) ||
          assertion.closed_offset <= assertion.opened_offset)) ||
      (assertion.valid_to !== null && assertion.valid_to <= assertion.valid_from)
    ) {
      throw new Error("invalid row");
    }
    return assertion;
  } catch {
    throw new TemporalProjectionError(
      "invalid_projection_state",
      "Stored temporal assertion is invalid.",
    );
  }
}

function toPublicAssertion(assertion: AssertionRecord): TemporalAssertion {
  return {
    assertion_event_id: assertion.assertion_event_id,
    subject_canonical_id: assertion.subject_canonical_id,
    predicate: assertion.predicate,
    value: assertion.value,
    valid_from: assertion.valid_from,
    valid_to: assertion.valid_to,
    evidence: assertion.evidence,
  };
}

function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw invalidTemporal("Temporal JSON contains a non-finite number.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw invalidTemporal("Temporal JSON contains a cycle.");
    ancestors.add(value);
    const encoded = `[${value.map((item) => canonicalJson(item, ancestors)).join(",")}]`;
    ancestors.delete(value);
    return encoded;
  }
  if (isRecord(value)) {
    if (ancestors.has(value)) throw invalidTemporal("Temporal JSON contains a cycle.");
    ancestors.add(value);
    const encoded = `{${Object.keys(value)
      .sort(compareText)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], ancestors)}`)
      .join(",")}}`;
    ancestors.delete(value);
    return encoded;
  }
  throw invalidTemporal("Temporal JSON contains an unsupported value.");
}

function assertOnlyKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
): void {
  const actual = Object.keys(value).sort(compareText);
  const wanted = [...expected].sort(compareText);
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw invalidTemporal("Temporal event contains missing or unknown fields.");
  }
}

function requireRecord(value: unknown, field: string): Readonly<Record<string, JsonValue>> {
  if (!isRecord(value)) throw invalidTemporal(`Temporal ${field} must be an object.`);
  return value as Readonly<Record<string, JsonValue>>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string") throw invalidTemporal(`Temporal ${field} must be a string.`);
  return value;
}

function requireCanonicalId(value: unknown, field: string): CanonicalId {
  try {
    return parseCanonicalId(requireString(value, field));
  } catch {
    throw invalidTemporal(`Temporal ${field} is invalid.`);
  }
}

function requireSafePath(value: unknown): string {
  const candidate = requireString(value, "evidence path");
  if (
    candidate.length < 4 ||
    candidate.length > 1_024 ||
    candidate.startsWith("/") ||
    candidate.includes("\\") ||
    candidate.includes("\u0000") ||
    !candidate.endsWith(".md") ||
    candidate.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw invalidTemporal("Temporal evidence path is invalid.");
  }
  return candidate;
}

function normalizeUtcTimestamp(value: string, message: string): string {
  if (!utcTimestampPattern.test(value)) throw invalidTemporal(message);
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw invalidTemporal(message);
  const [datePart, timePart] = value.split("T");
  const [year, month, day] = (datePart ?? "").split("-").map(Number);
  const [hour, minute, secondPart] = (timePart ?? "").replace(/Z$/, "").split(":");
  const second = Number((secondPart ?? "").split(".")[0]);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() + 1 !== month ||
    parsed.getUTCDate() !== day ||
    parsed.getUTCHours() !== Number(hour) ||
    parsed.getUTCMinutes() !== Number(minute) ||
    parsed.getUTCSeconds() !== second
  ) {
    throw invalidTemporal(message);
  }
  return parsed.toISOString();
}

function assertDatabasePath(value: string): void {
  if (
    typeof value !== "string" ||
    !path.isAbsolute(value) ||
    path.parse(value).root === value ||
    value.includes("\u0000")
  ) {
    throw new TemporalProjectionError(
      "invalid_database_path",
      "Temporal projection path must be an absolute non-root path.",
    );
  }
}

function invalidTemporal(message: string): TemporalProjectionError {
  return new TemporalProjectionError("invalid_temporal_event", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareAssertions(left: AssertionRecord, right: AssertionRecord): number {
  return compareText(
    `${left.subject_canonical_id}\u0000${left.predicate}\u0000${left.valid_from}\u0000${left.assertion_event_id}`,
    `${right.subject_canonical_id}\u0000${right.predicate}\u0000${right.valid_from}\u0000${right.assertion_event_id}`,
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
