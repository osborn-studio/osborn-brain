import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import Ajv from "ajv";

import resultSchema from "../../config/manual-supersede-result.schema.json" with { type: "json" };
import { parseCanonicalId } from "../../src/domain/canonical-identity.ts";
import { SQLiteEventLedger } from "../../src/storage/sqlite-event-ledger.ts";
import {
  acceptManualSupersede,
  rejectManualSupersede,
  SupersedeCommandError,
} from "../../src/temporal/supersede-service.ts";
import { SQLiteTemporalProjection } from "../../src/temporal/temporal-projection.ts";

const SUBJECT = parseCanonicalId("cnt_01J50000000000000000000001");
const EVIDENCE = parseCanonicalId("cnt_01J50000000000000000000002");
const temporaryRoot = path.resolve(import.meta.dir, "../../runtime/test-tmp");
const temporaryDirectories: string[] = [];
const validateResult = new Ajv({ allErrors: true, strict: true }).compile(resultSchema);

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function runtime() {
  await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(path.join(temporaryRoot, "manual-supersede-"));
  temporaryDirectories.push(directory);
  const ledger = new SQLiteEventLedger({ path: path.join(directory, "ledger.sqlite") });
  const first = await ledger.append({
    event_type: "decision.accepted",
    aggregate_type: "decision",
    aggregate_id: SUBJECT,
    occurred_at: "2026-06-25T10:00:00.000Z",
    actor: { actor_type: "user", actor_id: "supersede-test" },
    idempotency_key: "supersede:fixture:first",
    causation_event_id: null,
    correlation_id: "cor_supersede_fixture",
    payload: {
      temporal_assertion: {
        subject_canonical_id: SUBJECT,
        predicate: "project.scope",
        value: "capture-only",
        valid_from: "2026-06-25T00:00:00.000Z",
        evidence: {
          canonical_id: EVIDENCE,
          path: "decisions/first.md",
          anchor: "L10-L12",
        },
      },
    },
  });
  const projectionPath = path.join(directory, "timeline.sqlite");
  const projection = new SQLiteTemporalProjection({ path: projectionPath });
  await projection.rebuild(ledger);
  return { directory, ledger, first: first.event, projection, projectionPath };
}

function acceptanceInput(
  fixture: Awaited<ReturnType<typeof runtime>>,
  overrides: Record<string, unknown> = {},
) {
  return {
    ledger: fixture.ledger,
    projection: fixture.projection,
    priorAssertionEventId: fixture.first.event_id,
    subjectCanonicalId: SUBJECT,
    predicate: "project.scope",
    value: "include-one-today-candidate",
    validFrom: "2026-07-16T00:00:00.000Z",
    reason: "Accepted after grounded retrieval and citation checks.",
    evidence: {
      canonicalId: EVIDENCE,
      path: "decisions/second.md",
      anchor: "L20-L23",
    },
    occurredAt: "2026-07-16T10:00:00.000Z",
    actorId: "manual-reviewer",
    idempotencyKey: "supersede:manual:accept",
    correlationId: "cor_supersede_manual",
    ...overrides,
  };
}

describe("manual supersede", () => {
  it("appends one authoritative event and transactionally closes/opens the temporal interval", async () => {
    const fixture = await runtime();
    const accepted = await acceptManualSupersede(acceptanceInput(fixture));
    const duplicate = await acceptManualSupersede(acceptanceInput(fixture));
    const converged = await acceptManualSupersede(
      acceptanceInput(fixture, { markdownProjectionOffset: 2 }),
    );
    const head = await fixture.ledger.getHead();
    const before = fixture.projection.queryAsOf({
      subjectCanonicalId: SUBJECT,
      predicate: "project.scope",
      asOf: "2026-07-15T23:59:59.999Z",
      requiredEventOffset: 2,
    });
    const after = fixture.projection.queryAsOf({
      subjectCanonicalId: SUBJECT,
      predicate: "project.scope",
      asOf: "2026-07-16T00:00:00.000Z",
      requiredEventOffset: 2,
    });

    expect(accepted).toMatchObject({
      command: "accept",
      authority_state: "accepted",
      write_status: "appended",
      event_offset: 2,
      convergence: {
        state: "projection_pending",
        temporal: { state: "converged", projection_offset: 2 },
        markdown: { state: "pending", projection_offset: null },
      },
    });
    expect(duplicate).toMatchObject({
      write_status: "duplicate",
      event_id: accepted.event_id,
      event_offset: 2,
    });
    expect(converged).toMatchObject({
      write_status: "duplicate",
      convergence: {
        state: "converged",
        temporal: { state: "converged", projection_offset: 2 },
        markdown: { state: "converged", projection_offset: 2 },
      },
    });
    expect(head).toEqual({ event_count: 2, last_offset: 2 });
    expect(before.assertions[0]?.value).toBe("capture-only");
    expect(after.assertions).toHaveLength(1);
    expect(after.assertions[0]).toMatchObject({
      assertion_event_id: accepted.event_id,
      value: "include-one-today-candidate",
      valid_from: "2026-07-16T00:00:00.000Z",
    });
    expect(validateResult(accepted)).toBe(true);
    fixture.projection.close();
    fixture.ledger.close();
  });

  it("records rejection authoritatively without changing the assertion or requiring Markdown", async () => {
    const fixture = await runtime();
    const rejected = await rejectManualSupersede({
      ledger: fixture.ledger,
      projection: fixture.projection,
      priorAssertionEventId: fixture.first.event_id,
      subjectCanonicalId: SUBJECT,
      predicate: "project.scope",
      reason: "Candidate lacked direct evidence.",
      occurredAt: "2026-07-16T10:00:00.000Z",
      actorId: "manual-reviewer",
      idempotencyKey: "supersede:manual:reject",
      correlationId: "cor_supersede_reject",
    });
    const result = fixture.projection.queryAsOf({
      subjectCanonicalId: SUBJECT,
      predicate: "project.scope",
      asOf: "2026-07-18T00:00:00.000Z",
      requiredEventOffset: 2,
    });

    expect(rejected).toMatchObject({
      command: "reject",
      authority_state: "rejected",
      convergence: {
        state: "converged",
        temporal: { state: "converged", projection_offset: 2 },
        markdown: { state: "not_required" },
      },
    });
    expect(result.assertions).toHaveLength(1);
    expect(result.assertions[0]?.assertion_event_id).toBe(fixture.first.event_id);
    expect(validateResult(rejected)).toBe(true);
    fixture.projection.close();
    fixture.ledger.close();
  });

  it("keeps the prior projection intact when transactional close/open cannot commit", async () => {
    const fixture = await runtime();
    const database = new Database(fixture.projectionPath);
    database.run(`
      CREATE TRIGGER reject_second_temporal_insert
      BEFORE INSERT ON temporal_assertions
      WHEN NEW.opened_offset = 2
      BEGIN
        SELECT RAISE(ABORT, 'synthetic projection failure');
      END
    `);
    database.close(true);

    const accepted = await acceptManualSupersede(acceptanceInput(fixture));
    const oldSnapshot = fixture.projection.queryAsOf({
      subjectCanonicalId: SUBJECT,
      predicate: "project.scope",
      asOf: "2026-07-18T00:00:00.000Z",
      requiredEventOffset: 1,
    });
    const currentSnapshot = fixture.projection.queryAsOf({
      subjectCanonicalId: SUBJECT,
      predicate: "project.scope",
      asOf: "2026-07-18T00:00:00.000Z",
      requiredEventOffset: 2,
    });

    expect(accepted).toMatchObject({
      authority_state: "accepted",
      event_offset: 2,
      convergence: {
        state: "projection_pending",
        temporal: { state: "pending", projection_offset: 1 },
      },
    });
    expect(oldSnapshot.assertions[0]).toMatchObject({
      assertion_event_id: fixture.first.event_id,
      value: "capture-only",
      valid_to: null,
    });
    expect(currentSnapshot).toMatchObject({ state: "stale", assertions: [] });
    fixture.projection.close();
    fixture.ledger.close();
  });

  it("rejects an idempotency collision without appending another event", async () => {
    const fixture = await runtime();
    await acceptManualSupersede(acceptanceInput(fixture));

    await expect(
      acceptManualSupersede(
        acceptanceInput(fixture, { value: "different-value-with-same-idempotency-key" }),
      ),
    ).rejects.toBeInstanceOf(SupersedeCommandError);
    expect(await fixture.ledger.getHead()).toEqual({ event_count: 2, last_offset: 2 });
    fixture.projection.close();
    fixture.ledger.close();
  });
});
