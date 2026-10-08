import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MachineBudget,
  type MachineBudgetConfig,
  migrateMachineBudget,
} from "../../src/cloud-machine/budget.ts";
import type { ProviderExecution, ProviderRequest } from "../../src/local-console/provider.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";

// Explicit, ledger-recorded budget rotation (knowledge loop item 4, 2026-10-07). Synthetic rates only.
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});
const base: MachineBudgetConfig = {
  id: "old",
  model: "deepseek-flash",
  limit_micro_cny: 100000,
  input_micro_cny_per_million: 1000000,
  output_micro_cny_per_million: 1000000,
  input_token_ceiling: 1000,
  tariff_version: "synthetic",
  tariff_source: "https://synthetic.test/tariff",
};
const next: MachineBudgetConfig = { ...base, id: "new", limit_micro_cny: 300000 };
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "budget-migration-"));
  mkdirSync(path.join(root, "sources"));
  const open = () =>
    new LocalConsoleStore({
      path: path.join(root, "db.sqlite"),
      snapshots: path.join(root, "sources"),
    });
  let store = open();
  cleanups.push(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const budget = new MachineBudget(store, base);
  const request = (run: string) =>
    ({
      model: base.model,
      run_id: run,
      operation: "score",
      input_hash: "a".repeat(64),
    }) as ProviderRequest;
  const reply = (run: string, status = "succeeded") =>
    ({
      dispatched: true,
      rawReceipt: null,
      envelope: {
        ...request(run),
        schema_version: 1,
        started_at: "2026-01-01T00:00:00Z",
        finished_at: "2026-01-01T00:00:01Z",
        output: null,
        cost_usd: null,
        cost_basis: "unknown",
        error_class: null,
        provider: "deepseek-api",
        requested_model: base.model,
        actual_models: [base.model],
        usage: { input_tokens: 100, output_tokens: 10 },
        status,
        raw_receipt_hash: "b".repeat(64),
      },
    }) as ProviderExecution;
  const spend = (run: string, status = "succeeded") => {
    budget.reserve(request(run));
    budget.settle(request(run), reply(run, status));
  };
  const drain = () => {
    store.setPaused(true);
    store.appendBridgeRecord("cloud_machine_control", "admission", { stopped: true });
  };
  // Operator's pre-migration reconciliation with external evidence (after the last start and every call).
  const reconcile = (b = budget) => {
    const committed = b.status().committed_micro_cny;
    b.reconcile(committed, committed, "provider-usage-2026-10");
  };
  const reopen = () => {
    store.close();
    store = open();
    return store;
  };
  const request_ = {
    from: "old",
    to: next,
    carry: "committed" as const,
    evidence: "migration-2026-10",
  };
  const dbPath = path.join(root, "db.sqlite");
  return {
    get store() {
      return store;
    },
    root,
    dbPath,
    budget,
    request,
    reply,
    spend,
    drain,
    reconcile,
    reopen,
    migration: request_,
  };
}
const migrate = (f: ReturnType<typeof fixture>, over: object = {}, dryRun = false) =>
  migrateMachineBudget(f.store, { ...f.migration, ...over } as never, { dryRun });

test("migrates a drained, reconciled budget, carrying committed spend, and the new id then starts", () => {
  const f = fixture();
  f.budget.markStartup();
  f.spend("r1");
  f.drain();
  f.reconcile();
  const committed = f.budget.status().committed_micro_cny;
  expect(committed).toBeGreaterThan(0);
  const dry = migrate(f, {}, true);
  expect(dry).toMatchObject({
    status: "dry_run",
    from: "old",
    to: "new",
    carry: "committed",
    from_committed: committed,
    carried_committed: committed,
  });
  expect(f.store.latestBridgeRecord("machine_budget_binding", "runtime")).toEqual({ id: "old" });
  expect(migrate(f)).toMatchObject({ status: "migrated", carried_committed: committed });
  expect(f.store.latestBridgeRecord("machine_budget_closed", "old")).toEqual({
    to: "new",
    committed,
  });
  expect(f.store.latestBridgeRecord("machine_budget_binding", "runtime")).toMatchObject({
    id: "new",
    previous: "old",
  });
  expect(() => new MachineBudget(f.reopen(), base)).toThrow("budget_rotation_requires_migration");
  const rotated = new MachineBudget(f.store, next);
  expect(rotated.status()).toEqual({
    budget_id: "new",
    currency: "CNY",
    committed_micro_cny: committed,
    limit_micro_cny: 300000,
  });
  // Startup reconciliation then runs against the carried amount, as for any start.
  rotated.markStartup();
  rotated.reconcile(committed, committed, "after-migration");
  // Same request again is idempotent; a different one conflicts.
  expect(migrate(f)).toMatchObject({ status: "already_migrated" });
  expect(() => migrate(f, { evidence: "other" })).toThrow("budget_migration_conflict");
  expect(() => migrate(f, { carry: "zero" })).toThrow("budget_migration_conflict");
});

test("carry zero starts the successor at 0 and keeps the predecessor ledger", () => {
  const f = fixture();
  f.spend("r1");
  f.drain();
  f.reconcile();
  const committed = f.budget.status().committed_micro_cny;
  expect(migrate(f, { carry: "zero" })).toMatchObject({
    status: "migrated",
    from_committed: committed,
    carried_committed: 0,
  });
  expect(new MachineBudget(f.reopen(), next).status().committed_micro_cny).toBe(0);
  expect(f.store.latestBridgeRecord("machine_budget_total", "old")).toEqual({ committed });
});

test("refuses until admission is stopped, the store is paused and nothing is in flight", () => {
  const f = fixture();
  f.reconcile();
  expect(() => migrate(f)).toThrow("budget_migration_not_drained");
  f.store.setPaused(true);
  expect(() => migrate(f)).toThrow("budget_migration_not_drained");
  f.drain();
  f.store.appendBridgeRecord("cloud_machine_state", "job1", { phase: "running" });
  expect(() => migrate(f)).toThrow("budget_migration_jobs_active");
  f.store.appendBridgeRecord("cloud_machine_state", "job1", { phase: "held" });
  f.budget.reserve(f.request("inflight"));
  f.reconcile();
  expect(() => migrate(f)).toThrow("budget_migration_calls_in_flight");
});

test("requires a reconciliation after the last start, after unknown outcomes and after every call", () => {
  const f = fixture();
  f.drain();
  expect(() => migrate(f)).toThrow("budget_migration_reconciliation_required");
  f.reconcile();
  f.budget.markStartup(); // e.g. a restart after restoring an older backup
  expect(() => migrate(f)).toThrow("budget_migration_reconciliation_required");
  f.reconcile();
  f.spend("r2", "outcome_unknown");
  expect(() => migrate(f)).toThrow("budget_migration_reconciliation_required");
  f.reconcile();
  expect(migrate(f).status).toBe("migrated");
});

test("refuses violations, reused ids, a wrong predecessor, invalid targets and overflow", () => {
  const f = fixture();
  f.spend("r1");
  f.drain();
  f.reconcile();
  expect(() => migrate(f, { from: "other" })).toThrow("budget_migration_from_mismatch");
  expect(() => migrate(f, { to: { ...next, id: "old" } })).toThrow("budget_id_reused");
  expect(() => migrate(f, { to: { ...next, tariff_source: "http://x" } })).toThrow(
    "invalid_budget",
  );
  expect(() => migrate(f, { to: { ...next, limit_micro_cny: 1 } })).toThrow(
    "budget_migration_exceeds_limit",
  );
  expect(() => migrate(f, { evidence: "bad evidence!" })).toThrow("budget_invalid_migration");
  expect(() => migrate(f, { carry: "half" })).toThrow("budget_invalid_migration");
  f.store.appendBridgeRecord("machine_budget_reconciliation", "used", {
    expected: 0,
    accounted: 0,
    evidence: "x",
  });
  expect(() => migrate(f, { to: { ...next, id: "used" } })).toThrow("budget_id_reused");
  f.store.appendBridgeRecord("machine_budget_violation", "old", { exceeded: true });
  expect(() => migrate(f)).toThrow("budget_migration_violation");
  // Nothing was written by any refusal.
  expect(f.store.latestBridgeRecord("machine_budget_binding", "runtime")).toEqual({ id: "old" });
  expect(f.store.latestBridgeRecord("machine_budget_migration", "new")).toBeNull();
});

test("an unknown or missing call state is ledger corruption, never 'not reserved'", () => {
  const f = fixture();
  f.drain();
  f.store.appendBridgeRecord("machine_budget_call", "k".repeat(64), { reserved: 1 });
  f.reconcile();
  expect(() => migrate(f)).toThrow("budget_migration_ledger_invalid");
});

test("the constructor refuses tampered or incomplete migration history", () => {
  const f = fixture();
  f.drain();
  f.reconcile();
  migrate(f);
  f.store.appendBridgeRecord("machine_budget_binding", "runtime", { id: "new" }); // migration link removed
  expect(() => new MachineBudget(f.store, next)).toThrow("budget_migration_mismatch");
  f.store.appendBridgeRecord("machine_budget_binding", "runtime", {
    ...(f.store.bridgeRecords("machine_budget_binding").at(-2) as object),
  });
  expect(() => new MachineBudget(f.store, { ...next, limit_micro_cny: 400000 })).toThrow(
    "budget_migration_mismatch",
  );
  expect(new MachineBudget(f.store, next).status().budget_id).toBe("new");
});

test("history without a binding is refused instead of silently re-initialised", () => {
  const root = mkdtempSync(path.join(tmpdir(), "budget-history-"));
  mkdirSync(path.join(root, "sources"));
  const store = new LocalConsoleStore({
    path: path.join(root, "db.sqlite"),
    snapshots: path.join(root, "sources"),
  });
  cleanups.push(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  store.appendBridgeRecord("machine_budget_config", "old", { ...base });
  expect(() => new MachineBudget(store, next)).toThrow("budget_history_without_binding");
});

test("a closed budget never reserves, and new calls record their budget id", () => {
  const f = fixture();
  f.budget.reserve(f.request("r1"));
  const calls = f.store.latestBridgeRecordsByKind("machine_budget_call", 10);
  expect(calls[0]?.record).toMatchObject({ budget: "old", state: "reserved" });
  f.budget.settle(f.request("r1"), f.reply("r1"));
  f.drain();
  f.reconcile();
  migrate(f);
  expect(() => f.budget.reserve(f.request("r9"))).toThrow("budget_closed");
});

test("the per-key listing refuses to truncate", () => {
  const f = fixture();
  for (const run of ["a", "b", "c"]) f.budget.reserve(f.request(run));
  expect(() => f.store.latestBridgeRecordsByKind("machine_budget_call", 2)).toThrow(
    "journal_limit",
  );
  expect(f.store.latestBridgeRecordsByKind("machine_budget_call", 3)).toHaveLength(3);
});

test("dry run works on a read-only snapshot of the real database", () => {
  const f = fixture();
  f.drain();
  f.reconcile();
  const ro = new LocalConsoleStore({
    path: f.dbPath,
    snapshots: path.join(f.root, "sources"),
    readonly: true,
  });
  cleanups.push(() => ro.close());
  expect(migrateMachineBudget(ro, f.migration, { dryRun: true }).status).toBe("dry_run");
  expect(() => migrateMachineBudget(ro, f.migration)).toThrow();
});

test("a model switch is a migration to a budget for the new model; the old model is then refused", () => {
  // Knowledge loop item 10: configure_machine.py --switch-model drives exactly this ledger step.
  const f = fixture();
  f.budget.markStartup();
  f.spend("r1");
  f.drain();
  f.reconcile();
  const committed = f.budget.status().committed_micro_cny;
  const pro: MachineBudgetConfig = {
    ...next,
    id: "pro",
    model: "deepseek-v4-pro",
    input_micro_cny_per_million: 2000000,
  };
  expect(migrate(f, { to: pro })).toMatchObject({
    status: "migrated",
    carried_committed: committed,
  });
  const rotated = new MachineBudget(f.reopen(), pro);
  expect(rotated.status()).toMatchObject({ budget_id: "pro", committed_micro_cny: committed });
  expect(() => rotated.reserve(f.request("r2"))).toThrow("budget_model_conflict");
});
