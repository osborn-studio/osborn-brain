import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import {
  canonicalize,
  type FeedbackEnvelope,
  parseStrict,
  type SourceRecord,
} from "../../src/pa-bridge/contracts.ts";
import { FeedbackConsumer, VALUE_EVENT_TYPES } from "../../src/pa-bridge/feedback.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const rootFixture = resolve(import.meta.dir, "../fixtures/pa-bridge/s1/golden");
const record = parseStrict(
  readFileSync(join(rootFixture, "source-pack/source.json")),
) as SourceRecord;
const seed = parseStrict(readFileSync(join(rootFixture, "feedback.json"))) as FeedbackEnvelope;
const controls = parseStrict(
  readFileSync(join(rootFixture, "controls.json")),
) as FeedbackEnvelope[];
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
function fixture(mapped = true) {
  const root = temporaryDirectory("brain-pa-feedback-");
  mkdirSync(join(root, "sources"));
  const options = { path: join(root, "brain.sqlite"), snapshots: join(root, "sources") };
  const store = new LocalConsoleStore(options);
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  let closed = false;
  const close = () => {
    if (!closed) {
      store.close();
      closed = true;
    }
  };
  cleanup.push(close);
  if (mapped)
    store.appendBridgeRecord("mapping", "synthetic_mapping", {
      mapping_id: "synthetic_mapping",
      source_ref: record.source_ref,
      source_record: record,
      canonical_id: "synthetic_canonical",
      version_id: "synthetic_version",
      received_at: "2026-09-22T08:00:00.000Z",
    });
  const settings = {
    store,
    scope: record.source_ref.owner_scope,
    actorBinding: { external_actor: seed.actor_ref, local_actor: "fixture-owner" },
    now: () => Date.parse("2026-09-22T12:00:00.000Z"),
  };
  store.appendBridgeRecord("binding", "owner", {
    scope: settings.scope,
    actor: settings.actorBinding,
  });
  return { root, options, store, settings, close, consumer: new FeedbackConsumer(settings) };
}
function event(sequence = 1, patch: Partial<FeedbackEnvelope> = {}): FeedbackEnvelope {
  const id = randomUUID();
  return {
    ...structuredClone(seed),
    event_id: id,
    idempotency_key: id,
    producer_sequence: sequence,
    state_revision: sequence,
    ...patch,
  };
}
describe("external PA feedback uses the existing transaction ledger", () => {
  test("consumes S1 archive event without fabricating a read or value label, replay survives actual database close/reopen", () => {
    const { store, settings, options, close, consumer } = fixture();
    const first = consumer.consume(seed);
    expect(first.status).toBe("accepted");
    expect(first.next_cursor).toBe(1);
    expect(store.bridgeRecords("external_behavior").map((row) => row.event_type)).toEqual([
      "knowledge.archived",
    ]);
    expect(store.bridgeRecords("external_feedback")).toHaveLength(0);
    expect(store.bridgeRecords("behavior_projection")[0]?.state_after).toEqual(seed.state_after);
    close();
    const reopened = new LocalConsoleStore(options);
    cleanup.push(() => reopened.close());
    const replay = new FeedbackConsumer({ ...settings, store: reopened }).consume(seed);
    expect(replay.status).toBe("duplicate");
    expect(replay.receipt_id).toBe(first.receipt_id);
    expect(reopened.bridgeRecords("feedback_event")).toHaveLength(1);
  });
  test("all five labels bind PA actor/version with plan_id null and explicit phase/rubric", () => {
    const { store, consumer } = fixture();
    const golden = parseStrict(
      readFileSync(resolve(rootFixture, "../../value-feedback.json")),
    ) as FeedbackEnvelope[];
    for (const item of golden) consumer.consume(item);
    const saved = store.bridgeRecords("external_feedback");
    expect(saved.map((row) => row.decision)).toEqual([...VALUE_EVENT_TYPES]);
    for (const row of saved) {
      expect(row.origin).toBe("pa_reader");
      expect(row.plan_id).toBeNull();
      expect(row.actor_ref).toBe(seed.actor_ref);
      expect(row.local_actor_ref).toBe("fixture-owner");
      expect(row.local_version_id).toBe("synthetic_version");
    }
    expect(store.readReadingPlan()).toBeNull();
    expect(store.bridgeRecords("external_behavior")).toHaveLength(0);
  });
  test("rejects forged bindings, unmatched source versions, missing value semantics and null values", () => {
    const { consumer, store } = fixture();
    expect(() => consumer.consume(event(1, { actor_ref: randomUUID() }))).toThrow(
      "actor_binding_required",
    );
    expect(() =>
      consumer.consume(event(1, { owner_scope: { ...seed.owner_scope, user_id: randomUUID() } })),
    ).toThrow("scope_denied");
    expect(() =>
      consumer.consume(
        event(1, { source_ref: { ...record.source_ref, version_id: randomUUID() } }),
      ),
    ).toThrow("source_unmapped");
    expect(() => consumer.consume(event(1, { event_type: "reading.value.action_taken" }))).toThrow(
      "feedback_value_semantics_required",
    );
    expect(() =>
      consumer.consume(
        event(1, {
          event_type: "reading.value.changed_view",
          source_ref: null,
          phase: "after_reading",
          reason: "Synthetic",
          rubric_version: "fixture/1",
        }),
      ),
    ).toThrow("feedback_source_required");
    const firstControl = controls[0];
    if (!firstControl) throw new Error("fixture missing");
    expect(() =>
      consumer.consume({
        ...firstControl,
        event_type: "knowledge.archived",
        source_ref: { ...record.source_ref, raw_sha256: "0".repeat(64) },
      }),
    ).toThrow("source_ref_mismatch");
    expect(store.bridgeRecords("feedback_event")).toHaveLength(0);
    consumer.consume(event(1, { source_ref: null }));
    expect(store.bridgeRecords("external_behavior")).toHaveLength(1);
  });
  test("rejects event/key/sequence conflicts and reports contiguous cursor gaps without dropping late controls", () => {
    const { consumer, store } = fixture();
    const later = event(5);
    const first = consumer.consume(later);
    expect(first.next_cursor).toBe(0);
    expect(first.missing_sequence_ranges).toEqual([{ from: 1, to: 4 }]);
    expect(() => consumer.consume({ ...later, event_type: "knowledge.read" })).toThrow(
      "feedback_idempotency_conflict",
    );
    expect(() => consumer.consume(event(5))).toThrow("feedback_sequence_conflict");
    const firstControl = controls[0];
    if (!firstControl) throw new Error("fixture missing");
    const late = consumer.consume(firstControl);
    expect(late.next_cursor).toBe(0);
    expect(store.bridgeRecords("source_access").at(-1)?.allowed).toBe(false);
    expect(store.bridgeRecords("invalidation").at(-1)?.validity).toBe("withdrawn");
    expect(store.bridgeRecords("behavior_projection").at(-1)?.state_revision).toBe(5);
    const second = consumer.consume(seed);
    expect(second.next_cursor).toBe(2);
    expect(second.missing_sequence_ranges).toEqual([{ from: 3, to: 4 }]);
    expect(() => consumer.consume(event(1))).toThrow("feedback_sequence_conflict");
  });
  test("control batch persists source/scope denial and invalidate/receipt atomically; rights self-allow never reopens", () => {
    const { consumer, store } = fixture();
    const received = consumer.consumeBatch([seed, ...controls]);
    expect(received.receipts).toHaveLength(4);
    expect(received.status).toBe("accepted");
    expect(received.next_cursor).toBe(4);
    expect(
      store
        .bridgeRecords("feedback_event")
        .map((row) => (row.event as FeedbackEnvelope).event_type),
    ).toEqual(["source.withdrawn", "scope.revoked", "rights.changed", "knowledge.archived"]);
    expect(store.bridgeRecords("scope_guard").at(-1)?.denied).toBe(true);
    expect(store.bridgeRecords("source_control").map((row) => row.kind)).toEqual([
      "source.withdrawn",
      "source.withdrawn",
      "rights.changed",
    ]);
    expect(store.bridgeRecords("source_access").every((row) => row.allowed === false)).toBe(true);
    expect(store.bridgeRecords("outbound_receipt")).toHaveLength(4);
    expect(consumer.consume(seed).next_cursor).toBe(4);
  });
  test("a later behavior state fails closed when its earlier control is missing, without inventing control behavior", () => {
    const { consumer, store } = fixture();
    const later = event(10, {
      event_type: "knowledge.starred",
      state_after: { ...seed.state_after, scope_revoked: true, withdrawn_at: seed.occurred_at },
    });
    const receipt = consumer.consume(later);
    expect(receipt.next_cursor).toBe(0);
    expect(store.bridgeRecords("scope_guard")[0]?.basis).toBe("observed_state");
    expect(store.bridgeRecords("source_control")[0]?.basis).toBe("observed_state");
    expect(store.bridgeRecords("source_access")[0]?.allowed).toBe(false);
    expect(store.bridgeRecords("external_behavior").map((row) => row.event_type)).toEqual([
      "knowledge.starred",
    ]);
    expect(
      store
        .bridgeRecords("feedback_event")
        .map((row) => (row.event as FeedbackEnvelope).event_type),
    ).toEqual(["knowledge.starred"]);
    expect(store.bridgeRecords("invalidation")[0]?.validity).toBe("withdrawn");
  });
  test("controls received before import retain deny guards for future mapping", () => {
    const { consumer, store } = fixture(false);
    consumer.consumeBatch(controls);
    expect(store.bridgeRecords("source_control")).toHaveLength(3);
    expect(store.bridgeRecords("scope_guard").some((row) => row.basis === "control_event")).toBe(
      true,
    );
    expect(store.bridgeRecords("source_access")).toHaveLength(0);
  });
  test("failure at receipt write rolls back event, feedback, projection and controls", () => {
    const { consumer, store } = fixture();
    const append = store.appendBridgeRecord.bind(store);
    store.appendBridgeRecord = (kind, id, value) => {
      if (kind === "outbound_receipt") throw new Error("synthetic_disk_failure");
      append(kind, id, value);
    };
    const failed = consumer.consumeBatch([seed, ...controls]);
    expect(failed.status).toBe("rejected");
    expect(failed.errors.every((error) => error.error_code === "synthetic_disk_failure")).toBe(
      true,
    );
    for (const kind of [
      "feedback_event",
      "external_feedback",
      "external_behavior",
      "behavior_projection",
      "source_access",
      "source_control",
      "scope_guard",
      "invalidation",
      "outbound_receipt",
    ])
      expect(store.bridgeRecords(kind)).toHaveLength(0);
    store.appendBridgeRecord = append;
    expect(consumer.consumeBatch([seed, ...controls]).receipts).toHaveLength(4);
  });
  test("valid controls commit even if the same page contains invalid ordinary feedback; bad sequence remains unacked", () => {
    const { consumer, store } = fixture();
    const firstControl = controls[0];
    if (!firstControl) throw new Error("fixture missing");
    const bad = { ...seed, event_type: "reading.value.action_taken" };
    const result = consumer.consumeBatch([bad, firstControl]);
    expect(result.status).toBe("partial");
    expect(result.receipts.map((row) => row.input_pack_or_event_id)).toEqual([
      firstControl.event_id,
    ]);
    expect(result.errors).toEqual([
      { event_id: seed.event_id, error_code: "feedback_value_semantics_required" },
    ]);
    expect(result.next_cursor).toBe(0);
    expect(store.bridgeRecords("source_access").at(-1)?.allowed).toBe(false);
    expect(store.bridgeRecords("feedback_event")).toHaveLength(1);
    expect(store.bridgeRecords("outbound_receipt")).toHaveLength(1);
  });
  test("control source hash drift cannot block denial while ordinary evidence matching remains strict", () => {
    const { consumer, store } = fixture();
    const first = controls[0];
    if (!first) throw new Error("fixture missing");
    const result = consumer.consume({
      ...first,
      source_ref: { ...record.source_ref, raw_sha256: "0".repeat(64) },
    });
    expect(result.status).toBe("accepted");
    expect(store.bridgeRecords("source_access").at(-1)?.allowed).toBe(false);
    expect(store.bridgeRecords("source_control").at(-1)?.denied).toBe(true);
    expect(store.bridgeRecords("outbound_receipt")).toHaveLength(1);
  });
  test("feedback cannot invent or replace the persisted main actor binding", () => {
    const { settings } = fixture();
    expect(
      () =>
        new FeedbackConsumer({
          ...settings,
          actorBinding: { ...settings.actorBinding, local_actor: "impostor" },
        }),
    ).toThrow("actor_binding_required");
    const emptyStore = {
      bridgeTransaction<T>(operation: () => T) {
        return operation();
      },
      bridgeRecords() {
        return [];
      },
      appendBridgeRecord() {},
    };
    expect(() => new FeedbackConsumer({ ...settings, store: emptyStore })).toThrow(
      "actor_binding_required",
    );
  });
  test("explicit value supersession preserves audit and rejects cross-version or missing parents", () => {
    const { consumer, store } = fixture();
    const first = event(1, {
      event_type: "reading.value.worth_reading",
      phase: "after_reading",
      reason: "Synthetic initial label",
      rubric_version: "fixture/1",
    });
    consumer.consume(first);
    const second = event(2, {
      event_type: "reading.value.not_relevant",
      phase: "after_reading",
      reason: "Synthetic revision",
      rubric_version: "fixture/2",
      supersedes_event_id: first.event_id,
    });
    consumer.consume(second);
    expect(store.bridgeRecords("external_feedback")).toHaveLength(2);
    expect(() =>
      consumer.consume(
        event(3, {
          ...second,
          event_id: randomUUID(),
          idempotency_key: randomUUID(),
          producer_sequence: 3,
          supersedes_event_id: randomUUID(),
        }),
      ),
    ).toThrow("feedback_supersession_conflict");
    expect(canonicalize(store.bridgeRecords("external_feedback")[0])).toContain(first.event_id);
  });
});
