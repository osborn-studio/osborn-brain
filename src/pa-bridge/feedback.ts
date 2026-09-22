import { randomUUID } from "node:crypto";
import {
  canonicalize,
  digest,
  type FeedbackEnvelope,
  fail,
  type Scope,
  type SourceRef,
  validate,
} from "./contracts.ts";

export const VALUE_EVENT_TYPES = [
  "reading.value.worth_reading",
  "reading.value.defer",
  "reading.value.not_relevant",
  "reading.value.changed_view",
  "reading.value.action_taken",
] as const;
export type ValueEventType = (typeof VALUE_EVENT_TYPES)[number];
export interface ExternalReadingFeedback {
  feedback_id: string;
  event_id: string;
  origin: "pa_reader";
  plan_id: null;
  source_ref: SourceRef;
  local_version_id: string;
  owner_scope: Scope;
  actor_ref: string;
  local_actor_ref: string;
  decision: ValueEventType;
  phase: "before_reading" | "after_reading";
  reason: string;
  rubric_version: string;
  occurred_at: string;
  received_at: string;
  producer_sequence: number;
  supersedes_event_id: string | null;
}
export interface FeedbackReceipt {
  receipt_id: string;
  consumer: "brain-local";
  input_pack_or_event_id: string;
  input_sha256: string;
  received_at: string;
  status: "accepted" | "duplicate";
  consumer_record_refs: string[];
  next_cursor: number;
  observed_max_sequence: number;
  missing_sequence_ranges: { from: number; to: number }[];
}
export interface FeedbackBatchResult {
  receipts: FeedbackReceipt[];
  errors: { event_id?: string; error_code: string }[];
  status: "accepted" | "partial" | "rejected";
  next_cursor: number;
}
export interface FeedbackStore {
  bridgeTransaction<T>(operation: () => T): T;
  bridgeRecords(kind: string): Record<string, unknown>[];
  appendBridgeRecord(kind: string, id: string, record: object): void;
}
export interface FeedbackConsumerOptions {
  store: FeedbackStore;
  scope: Scope;
  actorBinding: { external_actor: string; local_actor: string };
  now?: () => number;
}
interface Mapping {
  mapping_id: string;
  source_ref: SourceRef;
  canonical_id: string;
  version_id: string;
}
interface StoredEvent {
  event: FeedbackEnvelope;
  input_sha256: string;
  receipt: FeedbackReceipt;
}
interface Projection {
  projection_key: string;
  owner_scope: Scope;
  state_revision: number;
  producer_sequence: number;
  state_after: FeedbackEnvelope["state_after"];
  event_id: string;
}
const same = (a: unknown, b: unknown) => canonicalize(a) === canonicalize(b);
const control = (event: FeedbackEnvelope) =>
  ["source.withdrawn", "scope.revoked", "rights.changed"].includes(event.event_type);

/** Uses only the existing Brain transaction/event ledger; no second Wiki or plan ledger. */
export class FeedbackConsumer {
  readonly #store: FeedbackStore;
  readonly #scope: Scope;
  readonly #binding: FeedbackConsumerOptions["actorBinding"];
  readonly #now: () => number;
  constructor(options: FeedbackConsumerOptions) {
    validate("Scope", options.scope);
    if (
      options.actorBinding.external_actor !== options.scope.user_id ||
      !options.actorBinding.local_actor.trim()
    )
      fail("actor_binding_required");
    const binding = options.store.bridgeRecords("binding")[0];
    if (!binding || !same(binding, { scope: options.scope, actor: options.actorBinding }))
      fail("actor_binding_required");
    this.#store = options.store;
    this.#scope = structuredClone(options.scope);
    this.#binding = { ...options.actorBinding };
    this.#now = options.now ?? Date.now;
  }
  #validate(input: unknown): FeedbackEnvelope {
    const event = validate<FeedbackEnvelope>("FeedbackEnvelope", input);
    if (
      !same(event.owner_scope, this.#scope) ||
      (event.source_ref && !same(event.source_ref.owner_scope, this.#scope))
    )
      fail("scope_denied");
    if (event.actor_ref !== this.#binding.external_actor) fail("actor_binding_required");
    return structuredClone(event);
  }
  consume(input: unknown): FeedbackReceipt {
    const event = this.#validate(input);
    return this.#store.bridgeTransaction(() => this.#consume(event));
  }
  /** Each event commits independently. Valid controls survive an unrelated malformed row. */
  consumeBatch(inputs: unknown[]): FeedbackBatchResult {
    if (!Array.isArray(inputs) || inputs.length > 128) fail("input_limit");
    const errors: FeedbackBatchResult["errors"] = [];
    const validated: FeedbackEnvelope[] = [];
    const errorFor = (input: unknown, error: unknown) => {
      const code = error instanceof Error ? error.message : "feedback_failed";
      const id =
        input && typeof input === "object" ? (input as Record<string, unknown>).event_id : null;
      errors.push({
        ...(typeof id === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
          ? { event_id: id }
          : {}),
        error_code: /^[a-z_]{1,80}$/.test(code) ? code : "feedback_failed",
      });
    };
    for (const input of inputs) {
      try {
        validated.push(this.#validate(input));
      } catch (error) {
        errorFor(input, error);
      }
    }
    validated.sort(
      (a, b) =>
        Number(control(b)) - Number(control(a)) || a.producer_sequence - b.producer_sequence,
    );
    const receipts: FeedbackReceipt[] = [];
    for (const event of validated) {
      try {
        receipts.push(this.#store.bridgeTransaction(() => this.#consume(event)));
      } catch (error) {
        errorFor(event, error);
      }
    }
    return {
      receipts,
      errors,
      status: errors.length ? (receipts.length ? "partial" : "rejected") : "accepted",
      next_cursor: this.#cursor(this.#events()).next_cursor,
    };
  }
  #events(): StoredEvent[] {
    return this.#store
      .bridgeRecords("feedback_event")
      .map((row) => row as unknown as StoredEvent)
      .filter((row) => row.event.producer === "pa" && same(row.event.owner_scope, this.#scope));
  }
  #cursor(
    events: StoredEvent[],
    incoming?: FeedbackEnvelope,
  ): Pick<FeedbackReceipt, "next_cursor" | "observed_max_sequence" | "missing_sequence_ranges"> {
    const sequences = [
      ...new Set([
        ...events.map((row) => row.event.producer_sequence),
        ...(incoming ? [incoming.producer_sequence] : []),
      ]),
    ].sort((a, b) => a - b);
    let next = 1;
    const missing: { from: number; to: number }[] = [];
    for (const sequence of sequences) {
      if (sequence > next) missing.push({ from: next, to: sequence - 1 });
      next = sequence + 1;
    }
    const max = sequences.at(-1) ?? 0;
    return {
      next_cursor: missing.length ? (missing[0]?.from ?? 1) - 1 : max,
      observed_max_sequence: max,
      missing_sequence_ranges: missing,
    };
  }
  #consume(event: FeedbackEnvelope): FeedbackReceipt {
    const inputHash = digest(event);
    const events = this.#events();
    const previous = events.find(
      (row) =>
        row.event.event_id === event.event_id ||
        row.event.idempotency_key === event.idempotency_key,
    );
    if (previous) {
      if (previous.input_sha256 !== inputHash) fail("feedback_idempotency_conflict");
      return { ...previous.receipt, status: "duplicate", ...this.#cursor(events) };
    }
    if (events.some((row) => row.event.producer_sequence === event.producer_sequence))
      fail("feedback_sequence_conflict");
    const mappings = this.#store
      .bridgeRecords("mapping")
      .map((row) => row as unknown as Mapping)
      .filter((row) => same(row.source_ref.owner_scope, this.#scope));
    const mapping = event.source_ref
      ? mappings.find((row) => same(row.source_ref, event.source_ref))
      : undefined;
    if (
      !control(event) &&
      event.source_ref &&
      !mapping &&
      mappings.some(
        (row) =>
          row.source_ref.source_id === event.source_ref?.source_id &&
          row.source_ref.version_id === event.source_ref?.version_id,
      )
    )
      fail("source_ref_mismatch");
    const isValue = (VALUE_EVENT_TYPES as readonly string[]).includes(event.event_type);
    if (!control(event) && event.source_ref && !mapping) fail("source_unmapped");
    if (control(event) && event.event_type !== "scope.revoked" && !event.source_ref)
      fail("control_source_required");
    if (isValue && (!mapping || !event.source_ref)) fail("feedback_source_required");
    if (
      isValue &&
      (!["before_reading", "after_reading"].includes(event.phase ?? "") ||
        !event.reason?.trim() ||
        !event.rubric_version?.trim())
    )
      fail("feedback_value_semantics_required");
    if (event.supersedes_event_id) {
      const replaced = events.find((row) => row.event.event_id === event.supersedes_event_id);
      if (
        !isValue ||
        !replaced ||
        !(VALUE_EVENT_TYPES as readonly string[]).includes(replaced.event.event_type) ||
        !same(replaced.event.source_ref, event.source_ref) ||
        replaced.event.actor_ref !== event.actor_ref ||
        replaced.event.phase !== event.phase ||
        replaced.event.producer_sequence >= event.producer_sequence
      )
        fail("feedback_supersession_conflict");
    }
    const at = new Date(this.#now()).toISOString();
    const refs: string[] = [event.event_id];
    const deniedScope = event.event_type === "scope.revoked" || event.state_after.scope_revoked;
    const explicitSourceControl = ["source.withdrawn", "rights.changed"].includes(event.event_type);
    const deniedSource = explicitSourceControl || event.state_after.withdrawn_at !== null;
    if (deniedScope || deniedSource) {
      const affected = deniedScope
        ? mappings
        : mappings.filter((row) => row.source_ref.source_id === event.source_ref?.source_id);
      if (deniedScope)
        this.#store.appendBridgeRecord("scope_guard", event.event_id, {
          owner_scope: this.#scope,
          denied: true,
          event_id: event.event_id,
          received_at: at,
          basis: event.event_type === "scope.revoked" ? "control_event" : "observed_state",
        });
      if (deniedSource && event.source_ref)
        this.#store.appendBridgeRecord("source_control", event.event_id, {
          source_ref: event.source_ref,
          kind: explicitSourceControl ? event.event_type : "source.withdrawn",
          denied: true,
          event_id: event.event_id,
          received_at: at,
          basis: explicitSourceControl ? "control_event" : "observed_state",
        });
      for (const row of affected) {
        const ref = `${event.event_id}_${row.version_id}`;
        refs.push(ref);
        this.#store.appendBridgeRecord("source_access", ref, {
          version_id: row.version_id,
          allowed: false,
          valid_until: at,
          event_id: event.event_id,
          reason: event.event_type,
          basis: control(event) ? "control_event" : "observed_state",
        });
        this.#store.appendBridgeRecord("invalidation", ref, {
          version_id: row.version_id,
          source_ref: row.source_ref,
          owner_scope: this.#scope,
          event_id: event.event_id,
          kind: event.event_type,
          validity:
            deniedScope ||
            event.state_after.withdrawn_at !== null ||
            event.event_type === "source.withdrawn"
              ? "withdrawn"
              : "stale",
          basis: control(event) ? "control_event" : "observed_state",
          received_at: at,
        });
      }
    }
    const projectionKey =
      event.pa_item_id ??
      (event.source_ref ? `${event.source_ref.source_id}:${event.source_ref.version_id}` : null);
    if (projectionKey) {
      const projection = this.#store
        .bridgeRecords("behavior_projection")
        .map((row) => row as unknown as Projection)
        .findLast(
          (row) => row.projection_key === projectionKey && same(row.owner_scope, this.#scope),
        );
      if (
        projection &&
        event.state_revision === projection.state_revision &&
        !same(event.state_after, projection.state_after) &&
        !control(event)
      )
        fail("feedback_projection_conflict");
      if (!projection || event.state_revision > projection.state_revision)
        this.#store.appendBridgeRecord("behavior_projection", event.event_id, {
          projection_key: projectionKey,
          owner_scope: this.#scope,
          state_revision: event.state_revision,
          producer_sequence: event.producer_sequence,
          state_after: event.state_after,
          event_id: event.event_id,
        });
    }
    if (isValue && mapping && event.source_ref) {
      const value: ExternalReadingFeedback = {
        feedback_id: randomUUID(),
        event_id: event.event_id,
        origin: "pa_reader",
        plan_id: null,
        source_ref: event.source_ref,
        local_version_id: mapping.version_id,
        owner_scope: this.#scope,
        actor_ref: event.actor_ref,
        local_actor_ref: this.#binding.local_actor,
        decision: event.event_type as ValueEventType,
        phase: event.phase as ExternalReadingFeedback["phase"],
        reason: event.reason ?? "",
        rubric_version: event.rubric_version ?? "",
        occurred_at: event.occurred_at,
        received_at: at,
        producer_sequence: event.producer_sequence,
        supersedes_event_id: event.supersedes_event_id ?? null,
      };
      this.#store.appendBridgeRecord("external_feedback", event.event_id, value);
      refs.push(value.feedback_id);
    } else if (!control(event)) {
      this.#store.appendBridgeRecord("external_behavior", event.event_id, {
        event_id: event.event_id,
        event_type: event.event_type,
        actor_ref: event.actor_ref,
        local_actor_ref: this.#binding.local_actor,
        owner_scope: this.#scope,
        source_ref: event.source_ref,
        pa_item_id: event.pa_item_id,
        state_after: event.state_after,
        occurred_at: event.occurred_at,
        received_at: at,
        producer_sequence: event.producer_sequence,
      });
    }
    const receipt: FeedbackReceipt = {
      receipt_id: randomUUID(),
      consumer: "brain-local",
      input_pack_or_event_id: event.event_id,
      input_sha256: inputHash,
      received_at: at,
      status: "accepted",
      consumer_record_refs: refs,
      ...this.#cursor(events, event),
    };
    this.#store.appendBridgeRecord("feedback_event", event.event_id, {
      event,
      input_sha256: inputHash,
      receipt,
    });
    this.#store.appendBridgeRecord("outbound_receipt", event.event_id, receipt);
    return receipt;
  }
}
