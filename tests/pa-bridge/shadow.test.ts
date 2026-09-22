import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertBaselineEligible,
  renderShadowEvaluation,
  type ShadowInput,
  type ShadowSourceRef,
  ShadowStore,
} from "../../src/pa-bridge/shadow.ts";

const roots: string[] = [];
const stores: ShadowStore[] = [];
const source: ShadowSourceRef = {
  owner_system: "pa",
  owner_scope: { user_id: "synthetic-owner", workspace_id: null },
  source_id: "source-one",
  version_id: "version-one",
  raw_sha256: "a".repeat(64),
};
const period = {
  actor_ref: source.owner_scope.user_id,
  owner_scope: source.owner_scope,
  evaluation_period_id: "week-one",
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function setup() {
  const root = mkdtempSync(join(tmpdir(), "brain-shadow-test-"));
  roots.push(root);
  const mainDatabasePath = join(root, "main.sqlite");
  const databasePath = join(root, "shadow.sqlite");
  const store = new ShadowStore({
    databasePath,
    mainDatabasePath,
    now: () => "2026-09-22T12:00:00.000Z",
  });
  stores.push(store);
  return { store, databasePath, mainDatabasePath };
}
function input(overrides: Partial<ShadowInput> = {}): ShadowInput {
  const request = new TextEncoder().encode('{"question":"WIKI_REL", "text":"合成公开样例"}\n');
  return {
    owner_scope: source.owner_scope,
    evaluation_period_id: period.evaluation_period_id,
    primitive: "WIKI_REL",
    source_refs: [source],
    request_bytes: request,
    input_cutoff_at: "2026-09-22T11:00:00.000Z",
    question_version: "wiki-rel/1",
    model: "fixture-only",
    model_config_sha256: hash("fixture-model"),
    adapter_version: "jev-fixture/1",
    candidate_set_sha256: hash("one-candidate"),
    versions: [{ kind: "wiki", id: "wiki-one", version: "revision-one", sha256: hash("wiki") }],
    rights: [
      {
        component_ref: "complete-request",
        request_sha256: hash(new TextDecoder().decode(request)),
        policy_ref: "policy/1",
        local_processing: true,
        external_processing: "deny",
        allowed_processors: [],
        valid_until: null,
      },
    ],
    mode: "fixture",
    fixture: { status: "completed", choice: "relevant", confidence: 0.95 },
    ...overrides,
  };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("isolated offline shadow evaluation", () => {
  test("freezes exact WIKI_REL request, reruns as new runs, and replays without an adapter", () => {
    const { store } = setup();
    store.openPeriod(period);
    const original = input();
    const first = store.run(original);
    const second = store.run(original);
    expect(first.run_id).not.toBe(second.run_id);
    expect(first.request_key).toBe(second.request_key);
    expect(store.snapshot(first.run_id, period).request_bytes).toEqual(original.request_bytes);
    original.request_bytes.fill(0);
    expect(store.snapshot(first.run_id, period).request_sha256).toBe(
      hash('{"question":"WIKI_REL", "text":"合成公开样例"}\n'),
    );
    expect(first.cost).toEqual({
      status: "not_incurred",
      currency: "USD",
      amount_micros: 0,
      budget_micros: 0,
    });
    const shown = store.replay({ ...period, run_id: first.run_id });
    expect(shown.output?.choice).toBe("relevant");
    expect(shown.receipt.operation).toBe("replay");
    expect(shown.exposure.producer_sequence).toBe(1);
  });

  test("policy and budget failures remain visible with no provider calls", () => {
    const { store } = setup();
    const blocked = store.run(input({ mode: "disabled" }));
    expect(blocked.status).toBe("policy_blocked");
    const allowed = input();
    const budget = store.run(
      input({
        mode: "disabled",
        rights: allowed.rights.map((right) => ({
          ...right,
          external_processing: "allowlisted",
          allowed_processors: ["fixture-only"],
        })),
      }),
    );
    expect(budget.status).toBe("budget_blocked");
    expect(budget.attempts).toBe(0);
    expect(store.run(input({ rights: [] })).status).toBe("policy_blocked");
    expect(
      store.run(
        input({
          rights: allowed.rights.map((right) => ({
            ...right,
            valid_until: "2026-09-21T00:00:00Z",
          })),
        }),
      ).status,
    ).toBe("policy_blocked");
  });

  test("exposure precedes display, survives reopen, and contaminates related source versions only", () => {
    const { store, databasePath, mainDatabasePath } = setup();
    expect(
      store.exposureCheck(period.actor_ref, period.owner_scope, period.evaluation_period_id, [
        source,
      ]).exposure_status,
    ).toBe("unknown");
    store.openPeriod(period);
    const before = store.exposureCheck(
      period.actor_ref,
      period.owner_scope,
      period.evaluation_period_id,
      [source],
    );
    expect(before.exposure_status).toBe("independent");
    assertBaselineEligible(before);
    const run = store.run(input());
    const shown = store.displayRun({ ...period, run_id: run.run_id });
    expect(shown.exposure.displayed_at).toBe("2026-09-22T12:00:00.000Z");
    const reopened = new ShadowStore({ databasePath, mainDatabasePath });
    stores.push(reopened);
    const exposed = reopened.exposureCheck(
      period.actor_ref,
      period.owner_scope,
      period.evaluation_period_id,
      [{ ...source, version_id: "new-version" }],
    );
    expect(exposed.exposure_status).toBe("assisted_exposed");
    expect(exposed.exposure_refs).toEqual([shown.exposure.event_id]);
    expect(() => assertBaselineEligible(exposed)).toThrow("shadow_exposure_blocks_baseline");
    expect(
      reopened.exposureCheck("other-actor", period.owner_scope, period.evaluation_period_id, [
        source,
      ]).exposure_status,
    ).toBe("unknown");
    expect(
      reopened.exposureCheck(period.actor_ref, period.owner_scope, period.evaluation_period_id, [
        { ...source, source_id: "unrelated" },
      ]).exposure_status,
    ).toBe("independent");
  });

  test("failed exposure write refuses display and rollback leaves no receipt", () => {
    const { store, databasePath } = setup();
    store.openPeriod(period);
    const run = store.run(input());
    const db = new Database(databasePath);
    db.exec(
      "CREATE TRIGGER fail_exposure BEFORE INSERT ON shadow_exposures BEGIN SELECT RAISE(ABORT, 'forced exposure failure'); END;",
    );
    expect(() => store.displayRun({ ...period, run_id: run.run_id })).toThrow(
      "exposure_persistence_failed",
    );
    expect(db.query("SELECT count(*) AS n FROM shadow_exposures").get()).toEqual({ n: 0 });
    expect(db.query("SELECT count(*) AS n FROM shadow_display_receipts").get()).toEqual({ n: 0 });
    db.close();
  });

  test("unknown coverage and cross-scope display cannot be presented as independent", () => {
    const { store } = setup();
    const run = store.run(input());
    expect(() => store.openPeriod(period)).toThrow("coverage_started_late");
    expect(() =>
      store.displayRun({
        ...period,
        owner_scope: { user_id: "other", workspace_id: null },
        run_id: run.run_id,
      }),
    ).toThrow("scope_denied");
    expect(() =>
      assertBaselineEligible(
        store.exposureCheck(period.actor_ref, period.owner_scope, period.evaluation_period_id, [
          source,
        ]),
      ),
    ).toThrow("shadow_exposure_coverage_unknown");
  });

  test("ghost actors cannot register coverage, see fixture results or retrieve raw requests", () => {
    const { store } = setup();
    store.openPeriod(period);
    const run = store.run(input());
    const ghost = { ...period, actor_ref: "ghost" };
    expect(() => store.openPeriod(ghost)).toThrow("scope_denied");
    expect(() => store.displayRun({ ...ghost, run_id: run.run_id })).toThrow("scope_denied");
    expect(() => store.replay({ ...ghost, run_id: run.run_id })).toThrow("scope_denied");
    expect(() => store.snapshot(run.run_id, ghost)).toThrow("scope_denied");
    expect(
      store.exposureCheck(period.actor_ref, period.owner_scope, period.evaluation_period_id, [
        source,
      ]).exposure_status,
    ).toBe("independent");
    expect(store.exportExposureLog(period).events).toHaveLength(0);
  });

  test("acceptance guard serializes another connection's exposure and rejects async callbacks", () => {
    const { store, databasePath, mainDatabasePath } = setup();
    store.openPeriod(period);
    const run = store.run(input());
    const other = new ShadowStore({ databasePath, mainDatabasePath });
    stores.push(other);
    let accepted = false;
    store.withExposureCheck(
      period.actor_ref,
      period.owner_scope,
      period.evaluation_period_id,
      [source],
      (check) => {
        assertBaselineEligible(check);
        expect(() => other.displayRun({ ...period, run_id: run.run_id })).toThrow(
          "exposure_persistence_failed",
        );
        accepted = true;
      },
    );
    expect(accepted).toBe(true);
    other.displayRun({ ...period, run_id: run.run_id });
    expect(() =>
      store.withExposureCheck(
        period.actor_ref,
        period.owner_scope,
        period.evaluation_period_id,
        [source],
        assertBaselineEligible,
      ),
    ).toThrow("shadow_exposure_blocks_baseline");
    expect(() =>
      store.withExposureCheck(
        period.actor_ref,
        period.owner_scope,
        period.evaluation_period_id,
        [source],
        (() => Promise.resolve()) as unknown as () => void,
      ),
    ).toThrow("async_exposure_guard_forbidden");
    let asyncSideEffect = false;
    expect(() =>
      store.withExposureCheck(
        period.actor_ref,
        period.owner_scope,
        period.evaluation_period_id,
        [source],
        (async () => {
          asyncSideEffect = true;
        }) as unknown as () => void,
      ),
    ).toThrow("async_exposure_guard_forbidden");
    expect(asyncSideEffect).toBe(false);
  });

  test("independent review page escapes data, exports exposure receipts, and cannot bypass a failed write", () => {
    const { store, databasePath } = setup();
    store.openPeriod(period);
    const run = store.run(input({ model: "<script>untrusted</script>" }));
    const page = renderShadowEvaluation(store, { ...period, run_id: run.run_id });
    expect(page).toContain("&lt;script&gt;untrusted&lt;/script&gt;");
    expect(page).not.toContain("<script>untrusted</script>");
    expect(page).toContain("仅供隔离评测");
    const log = store.exportExposureLog(period);
    expect(log.coverage).toBe("complete_since_period_open");
    expect(log.events).toHaveLength(1);
    expect(log.receipts).toHaveLength(1);
    const db = new Database(databasePath);
    db.exec(
      "CREATE TRIGGER fail_receipt BEFORE INSERT ON shadow_display_receipts BEGIN SELECT RAISE(ABORT, 'forced receipt failure'); END;",
    );
    expect(() => renderShadowEvaluation(store, { ...period, run_id: run.run_id })).toThrow(
      "exposure_persistence_failed",
    );
    expect(store.exportExposureLog(period).events).toHaveLength(1);
    db.close();
  });

  test("snapshots and exposure coverage are append only and injected adapters never run", () => {
    const { store, databasePath, mainDatabasePath } = setup();
    let calls = 0;
    const reserved = new ShadowStore({
      databasePath,
      mainDatabasePath,
      now: () => "2026-09-22T12:00:00.000Z",
      adapter: {
        version: "future/1",
        async evaluate() {
          calls++;
          throw new Error("must not be invoked");
        },
      },
    });
    stores.push(reserved);
    reserved.openPeriod(period);
    reserved.run(input());
    reserved.run(input({ mode: "disabled" }));
    expect(calls).toBe(0);
    const db = new Database(databasePath);
    expect(() => db.exec("DELETE FROM shadow_periods")).toThrow("append_only");
    expect(() => db.exec("UPDATE shadow_snapshots SET request_sha256='changed'")).toThrow(
      "append_only",
    );
    db.close();
    expect(store.exportExposureLog({ ...period, actor_ref: "uncovered" }).coverage).toBe("unknown");
  });

  test("exposed human acceptance remains append-only in the isolated store with retry conflict detection", () => {
    const { store } = setup();
    store.openPeriod(period);
    const run = store.run(input());
    store.displayRun({ ...period, run_id: run.run_id });
    const record = {
      acceptance_id: "accept-one",
      idempotency_key: "retry-one",
      input_sha256: hash("input"),
      text: "人工接受的合成样例",
      human_accepted: true,
    };
    store.withExposureCheck(
      period.actor_ref,
      period.owner_scope,
      period.evaluation_period_id,
      [source],
      (check) => {
        expect(check.exposure_status).toBe("assisted_exposed");
        expect(store.saveQuarantinedAcceptance(record)).toEqual(record);
        expect(store.saveQuarantinedAcceptance(record)).toEqual(record);
        expect(() => store.saveQuarantinedAcceptance({ ...record, text: "changed" })).toThrow(
          "idempotency_conflict",
        );
      },
    );
    expect(store.readQuarantinedAcceptance("retry-one")).toEqual(record);
  });

  test("flipping or removing all fixtures cannot change frozen mainline digest", () => {
    const { store, databasePath, mainDatabasePath } = setup();
    const main = new Database(mainDatabasePath);
    main.exec("CREATE TABLE baseline (payload TEXT NOT NULL)");
    const baseline = {
      candidates: [
        { id: "one", rank: 1, selected: true, disposition: "selected", reason: "source evidence" },
      ],
      wiki_content_sha256: hash("cited wiki"),
      generation_prompt_sha256: hash("exact\n生成字节"),
    };
    main.query("INSERT INTO baseline VALUES (?)").run(JSON.stringify(baseline));
    const before = hash(JSON.stringify(main.query("SELECT * FROM baseline").all()));
    store.run(input());
    store.run(input({ fixture: { status: "completed", choice: "irrelevant", confidence: 0.01 } }));
    store.close();
    rmSync(databasePath);
    const after = hash(JSON.stringify(main.query("SELECT * FROM baseline").all()));
    expect(after).toBe(before);
    main.close();
    expect(() => new ShadowStore({ databasePath: mainDatabasePath, mainDatabasePath })).toThrow(
      "shadow_database_not_isolated",
    );
  });
});
