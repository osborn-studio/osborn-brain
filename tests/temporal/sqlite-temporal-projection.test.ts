import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import { parseCanonicalId } from "../../src/domain/canonical-identity.ts";
import type { JsonObject } from "../../src/domain/event-ledger.ts";
import { SQLiteEventLedger } from "../../src/storage/sqlite-event-ledger.ts";
import { SQLiteTemporalProjection } from "../../src/temporal/temporal-projection.ts";

const SUBJECT = parseCanonicalId("cnt_01J40000000000000000000001");
const EVIDENCE = parseCanonicalId("cnt_01J40000000000000000000002");
const temporaryDirectories: string[] = [];
const temporaryRoot = path.resolve(import.meta.dir, "../../runtime/test-tmp");

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function paths() {
  await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(path.join(temporaryRoot, "temporal-projection-"));
  temporaryDirectories.push(directory);
  return {
    ledger: path.join(directory, "ledger.sqlite"),
    projection: path.join(directory, "timeline.sqlite"),
  };
}

function acceptedPayload(value: string, validFrom: string): JsonObject {
  return {
    temporal_assertion: {
      subject_canonical_id: SUBJECT,
      predicate: "project.scope",
      value,
      valid_from: validFrom,
      evidence: {
        canonical_id: EVIDENCE,
        path: "evidence/scope.md",
        anchor: "L20-L22",
      },
    },
  };
}

describe("SQLiteTemporalProjection", () => {
  it("rebuilds half-open as-of truth with canonical evidence", async () => {
    const filePaths = await paths();
    const ledger = new SQLiteEventLedger({ path: filePaths.ledger });
    const first = await ledger.append({
      event_type: "decision.accepted",
      aggregate_type: "decision",
      aggregate_id: SUBJECT,
      occurred_at: "2026-06-25T10:00:00.000Z",
      actor: { actor_type: "user", actor_id: "temporal-test" },
      idempotency_key: "temporal:scope:first",
      causation_event_id: null,
      correlation_id: "cor_temporal_scope",
      payload: acceptedPayload("capture-and-retrieval", "2026-06-25T00:00:00.000Z"),
    });
    await ledger.append({
      event_type: "decision.reversed",
      aggregate_type: "decision",
      aggregate_id: SUBJECT,
      occurred_at: "2026-07-16T10:00:00.000Z",
      actor: { actor_type: "user", actor_id: "temporal-test" },
      idempotency_key: "temporal:scope:close-first",
      causation_event_id: first.event.event_id,
      correlation_id: "cor_temporal_scope",
      payload: {
        temporal_reversal: {
          assertion_event_id: first.event.event_id,
          valid_to: "2026-07-16T00:00:00.000Z",
        },
      },
    });
    const second = await ledger.append({
      event_type: "decision.accepted",
      aggregate_type: "decision",
      aggregate_id: SUBJECT,
      occurred_at: "2026-07-16T10:01:00.000Z",
      actor: { actor_type: "user", actor_id: "temporal-test" },
      idempotency_key: "temporal:scope:second",
      causation_event_id: first.event.event_id,
      correlation_id: "cor_temporal_scope",
      payload: acceptedPayload("include-one-today-candidate", "2026-07-16T00:00:00.000Z"),
    });

    const projection = new SQLiteTemporalProjection({ path: filePaths.projection });
    const checkpoint = await projection.rebuild(ledger);
    const before = projection.queryAsOf({
      subjectCanonicalId: SUBJECT,
      predicate: "project.scope",
      asOf: "2026-07-15T23:59:59.999Z",
      requiredEventOffset: 3,
    });
    const boundary = projection.queryAsOf({
      subjectCanonicalId: SUBJECT,
      predicate: "project.scope",
      asOf: "2026-07-16T00:00:00.000Z",
      requiredEventOffset: 3,
    });

    expect(checkpoint).toMatchObject({ last_offset: 3, event_count: 3, assertion_count: 2 });
    expect(checkpoint.projection_checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(before).toMatchObject({ state: "supported", projection_offset: 3 });
    expect(before.assertions[0]).toMatchObject({
      assertion_event_id: first.event.event_id,
      value: "capture-and-retrieval",
      valid_to: "2026-07-16T00:00:00.000Z",
      evidence: {
        event_id: first.event.event_id,
        canonical_id: EVIDENCE,
        path: "evidence/scope.md",
        anchor: "L20-L22",
      },
    });
    expect(boundary.assertions).toHaveLength(1);
    expect(boundary.assertions[0]?.assertion_event_id).toBe(second.event.event_id);
    projection.close();
    ledger.close();
  });

  it("fails closed when the projection checkpoint is behind the required ledger offset", async () => {
    const filePaths = await paths();
    const ledger = new SQLiteEventLedger({ path: filePaths.ledger });
    await ledger.append({
      event_type: "decision.accepted",
      aggregate_type: "decision",
      aggregate_id: SUBJECT,
      occurred_at: "2026-07-16T10:00:00.000Z",
      actor: { actor_type: "user", actor_id: "temporal-test" },
      idempotency_key: "temporal:stale:first",
      causation_event_id: null,
      correlation_id: "cor_temporal_stale",
      payload: acceptedPayload("first", "2026-07-16T00:00:00.000Z"),
    });
    const projection = new SQLiteTemporalProjection({ path: filePaths.projection });
    await projection.rebuild(ledger);
    await ledger.append({
      event_type: "projection.rebuilt",
      aggregate_type: "projection",
      aggregate_id: "gbrain",
      occurred_at: "2026-07-17T10:00:00.000Z",
      actor: { actor_type: "system", actor_id: "temporal-test" },
      idempotency_key: "temporal:stale:second",
      causation_event_id: null,
      correlation_id: "cor_temporal_stale",
      payload: { projection: "gbrain" },
    });

    const stale = projection.queryAsOf({
      subjectCanonicalId: SUBJECT,
      predicate: "project.scope",
      asOf: "2026-07-18T00:00:00.0Z",
      requiredEventOffset: 2,
    });

    expect(stale).toEqual({
      schema_version: "osborn-timeline-v1",
      state: "stale",
      subject_canonical_id: SUBJECT,
      predicate: "project.scope",
      as_of: "2026-07-18T00:00:00.000Z",
      required_event_offset: 2,
      projection_offset: 1,
      assertions: [],
      gaps: ["Temporal projection offset does not match the required event offset; rebuild it."],
    });
    projection.close();
    ledger.close();
  });
});
