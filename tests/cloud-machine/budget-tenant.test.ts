import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  boundVersion,
  MachineBudget,
  type MachineBudgetConfig,
  migrateMachineBudget,
  perArticleBound,
} from "../../src/cloud-machine/budget.ts";
import type { ProviderExecution, ProviderRequest } from "../../src/local-console/provider.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";

// Per-user budgets (spec 7.3). Synthetic rates only.
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});
const config = (id: string, limit = 100000): MachineBudgetConfig => ({
  id,
  model: "deepseek-flash",
  limit_micro_cny: limit,
  input_micro_cny_per_million: 1000000,
  output_micro_cny_per_million: 1000000,
  input_token_ceiling: 1000,
  tariff_version: "synthetic",
  tariff_source: "https://synthetic.test/tariff",
});
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "budget-tenant-"));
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
  const request = (run: string) =>
    ({
      model: "deepseek-flash",
      run_id: run,
      operation: "score",
      input_hash: "a".repeat(64),
    }) as ProviderRequest;
  const reply = (run: string, usage = { input_tokens: 100, output_tokens: 10 }) =>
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
        requested_model: "deepseek-flash",
        actual_models: ["deepseek-flash"],
        usage,
        status: "succeeded",
        raw_receipt_hash: "b".repeat(64),
      },
    }) as ProviderExecution;
  return {
    root,
    get store() {
      return store;
    },
    request,
    reply,
    reopen() {
      store.close();
      store = open();
      return store;
    },
  };
}
const ref = (n: number, attempt = 1) => ({
  job_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  attempt,
});

test("tenant budgets bind under runtime:<user>, tag every record with the user and never touch each other", () => {
  const f = fixture();
  const a = new MachineBudget(f.store, config("a-budget"), A);
  const b = new MachineBudget(f.store, config("b-budget", 50000), B);
  expect(f.store.latestBridgeRecord("machine_budget_binding", `runtime:${A}`)).toEqual({
    id: "a-budget",
    user: A,
  });
  expect(f.store.latestBridgeRecord("machine_budget_binding", `runtime:${B}`)).toEqual({
    id: "b-budget",
    user: B,
  });
  expect(f.store.latestBridgeRecord("machine_budget_binding", "runtime")).toBeNull();
  a.markStartup();
  a.reserve(f.request("r1"), ref(1));
  a.settle(f.request("r1"), f.reply("r1"), ref(1));
  a.reconcile(a.status().committed_micro_cny, a.status().committed_micro_cny + 5, "evidence-1");
  b.reserve(f.request("r1"), ref(2)); // the same run id on another tenant is a different ledger
  const kinds = [
    "machine_budget_config",
    "machine_budget_total",
    "machine_budget_call",
    "machine_budget_reconciliation",
    "machine_budget_reconciliation_required",
    "machine_budget_job",
  ];
  for (const kind of kinds)
    for (const row of f.store.latestBridgeRecordsByKind(kind, 100))
      expect(row.record.user, `${kind}:${row.id}`).toBeOneOf([A, B]);
  expect(a.status().committed_micro_cny).not.toBe(b.status().committed_micro_cny);
  expect(f.store.latestBridgeRecord("machine_budget_total", "b-budget")?.user).toBe(B);
});

test("one tenant's tariff violation blocks only that tenant's budget", () => {
  const f = fixture();
  const a = new MachineBudget(f.store, config("a-budget"), A);
  const b = new MachineBudget(f.store, config("b-budget"), B);
  a.reserve(f.request("r1"), ref(1));
  a.settle(f.request("r1"), f.reply("r1", { input_tokens: 5000, output_tokens: 9000 }), ref(1));
  expect(a.canStart()).toBe(false);
  expect(() => a.reserve(f.request("r2"), ref(1))).toThrow("budget_tariff_violation");
  expect(b.canStart()).toBe(true);
  b.reserve(f.request("r2"), ref(2));
});

test("a budget record belongs to exactly one user", () => {
  const f = fixture();
  new MachineBudget(f.store, config("shared"), A);
  expect(() => new MachineBudget(f.store, config("shared"), B)).toThrow("budget_user_mismatch");
  expect(() => new MachineBudget(f.store, config("x"), "not-a-uuid")).toThrow("invalid_budget");
});

test("a new tenant can join a ledger that already serves other tenants", () => {
  const f = fixture();
  new MachineBudget(f.store, config("a-budget"), A).reserve(f.request("r1"), ref(1));
  expect(() => new MachineBudget(f.store, config("b-budget"), B)).not.toThrow();
  // A pre-tenant ledger without any binding is still refused for a tenant budget.
  const g = fixture();
  g.store.appendBridgeRecord("machine_budget_config", "ghost", { ...config("ghost") });
  expect(() => new MachineBudget(g.store, config("b-budget"), B)).toThrow(
    "budget_history_without_binding",
  );
});

test("the pre-tenant ledger is adopted by its owner once: identical totals, user on every record, idempotent", () => {
  const f = fixture();
  const legacy = new MachineBudget(f.store, config("old-budget"));
  legacy.markStartup();
  legacy.reserve(f.request("r1"));
  legacy.settle(f.request("r1"), f.reply("r1"));
  legacy.reserve(f.request("r2"));
  const committed = legacy.status().committed_micro_cny;
  expect(f.store.latestBridgeRecord("machine_budget_binding", "runtime")).toEqual({
    id: "old-budget",
  });
  const tenant = new MachineBudget(f.store, config("old-budget"), A);
  expect(tenant.status().committed_micro_cny).toBe(committed);
  expect(f.store.latestBridgeRecord("machine_budget_binding", `runtime:${A}`)).toEqual({
    id: "old-budget",
    user: A,
  });
  const calls = f.store.latestBridgeRecordsByKind("machine_budget_call", 100);
  expect(calls).toHaveLength(2);
  for (const call of calls) expect(call.record.user).toBe(A);
  expect(f.store.latestBridgeRecord("machine_budget_total", "old-budget")?.user).toBe(A);
  // Idempotent: a restart appends nothing new beyond what the constructor always checks.
  const events = f.store.events().length;
  new MachineBudget(f.store, config("old-budget"), A);
  expect(f.store.events().length).toBe(events);
  // The adopted ledger is not available to any other tenant under the same budget id.
  expect(() => new MachineBudget(f.store, config("old-budget"), B)).toThrow("budget_user_mismatch");
});

test("per-job usage statement: calls are accounted per attempt and priced against the bound version", () => {
  const f = fixture();
  const budget = new MachineBudget(f.store, config("a-budget"), A);
  budget.reserve(f.request("r1"), ref(1));
  budget.settle(f.request("r1"), f.reply("r1"), ref(1));
  budget.reserve(f.request("r2"), ref(1));
  // A reserved, unsettled call is accounted at its full reserve (unknown stays charged).
  const usage = budget.jobUsage(ref(1), "basis-1");
  expect(usage?.calls).toHaveLength(2);
  expect(usage?.calls[0]).toEqual({ input_tokens: 100, output_tokens: 10, cost_micro_cny: 110 });
  expect(usage?.calls[1]).toMatchObject({ input_tokens: 0, output_tokens: 0 });
  expect(usage?.total_micro_cny).toBe(
    (usage?.calls ?? []).reduce((s, c) => s + c.cost_micro_cny, 0),
  );
  expect(usage?.basis_version).toBe("basis-1");
  expect(budget.jobUsage(ref(1, 2), "x")).toBeNull();
  expect(budget.jobUsage(ref(9), "x")).toBeNull();
  expect(budget.articleBound()).toEqual({
    micro_cny: perArticleBound(config("a-budget")),
    version: boundVersion(config("a-budget")),
  });
});

test("migration is per tenant: the other tenant's binding and ledger are untouched", () => {
  const f = fixture();
  const a = new MachineBudget(f.store, config("a-old"), A);
  const b = new MachineBudget(f.store, config("b-old"), B);
  a.markStartup();
  a.reserve(f.request("r1"), ref(1));
  a.settle(f.request("r1"), f.reply("r1"), ref(1));
  b.reserve(f.request("r1"), ref(2)); // B's call stays reserved (in flight) - must not block A
  f.store.setPaused(true);
  f.store.appendBridgeRecord("cloud_machine_control", "admission:" + A, { stopped: true });
  const committed = a.status().committed_micro_cny;
  a.reconcile(committed, committed, "provider-usage-1");
  const request = {
    from: "a-old",
    to: config("a-new", 300000),
    carry: "committed",
    evidence: "m-1",
  };
  expect(migrateMachineBudget(f.store, request as never, { user: A })).toMatchObject({
    status: "migrated",
    carried_committed: committed,
  });
  expect(f.store.latestBridgeRecord("machine_budget_binding", `runtime:${A}`)).toMatchObject({
    id: "a-new",
    previous: "a-old",
    user: A,
  });
  expect(f.store.latestBridgeRecord("machine_budget_binding", `runtime:${B}`)).toEqual({
    id: "b-old",
    user: B,
  });
  expect(f.store.latestBridgeRecord("machine_budget_migration", "a-new")?.user).toBe(A);
  // The migrated tenant restarts on the new budget; B is unaffected.
  expect(new MachineBudget(f.store, config("a-new", 300000), A).status().committed_micro_cny).toBe(
    committed,
  );
  expect(
    new MachineBudget(f.store, config("b-old"), B).status().committed_micro_cny,
  ).toBeGreaterThan(0);
  // Idempotent replay and a migration for the wrong tenant.
  expect(migrateMachineBudget(f.store, request as never, { user: A }).status).toBe(
    "already_migrated",
  );
  expect(() =>
    migrateMachineBudget(f.store, { ...request, from: "a-old", to: config("zz") } as never, {
      user: B,
    }),
  ).toThrow("budget_migration_from_mismatch");
});

test("migration refuses while that tenant has an active task, but not for another tenant's", () => {
  const f = fixture();
  const a = new MachineBudget(f.store, config("a-old"), A);
  new MachineBudget(f.store, config("b-old"), B);
  a.markStartup();
  a.reconcile(0, 0, "provider-usage-1");
  f.store.setPaused(true);
  f.store.appendBridgeRecord("cloud_machine_control", "admission:" + A, { stopped: true });
  const request = { from: "a-old", to: config("a-new"), carry: "zero", evidence: "m-1" };
  const state = (user: string | undefined, phase: string) =>
    f.store.appendBridgeRecord(
      "cloud_machine_state",
      `00000000-0000-4000-8000-0000000000${user === B ? "bb" : "aa"}`,
      {
        id: `00000000-0000-4000-8000-0000000000${user === B ? "bb" : "aa"}`,
        phase,
        job_id: null,
        ...(user ? { user } : {}),
      },
    );
  state(B, "running");
  expect(migrateMachineBudget(f.store, request as never, { user: A, dryRun: true }).status).toBe(
    "dry_run",
  );
  state(A, "running");
  expect(() => migrateMachineBudget(f.store, request as never, { user: A })).toThrow(
    "budget_migration_jobs_active",
  );
  state(A, "published");
  // A state that predates tenants may belong to anyone and therefore blocks everyone.
  f.store.appendBridgeRecord("cloud_machine_state", "00000000-0000-4000-8000-0000000000cc", {
    id: "00000000-0000-4000-8000-0000000000cc",
    phase: "claimed",
    job_id: null,
  });
  expect(() => migrateMachineBudget(f.store, request as never, { user: A })).toThrow(
    "budget_migration_jobs_active",
  );
});

test("a global drain also satisfies a tenant migration; without any stop it is refused", () => {
  const f = fixture();
  const a = new MachineBudget(f.store, config("a-old"), A);
  a.markStartup();
  a.reconcile(0, 0, "provider-usage-1");
  const request = { from: "a-old", to: config("a-new"), carry: "zero", evidence: "m-1" };
  f.store.setPaused(true);
  expect(() => migrateMachineBudget(f.store, request as never, { user: A })).toThrow(
    "budget_migration_not_drained",
  );
  f.store.appendBridgeRecord("cloud_machine_control", "admission", { stopped: true });
  expect(migrateMachineBudget(f.store, request as never, { user: A }).status).toBe("migrated");
});

test("bridge keys accept one tenant-scoped colon segment and nothing else", () => {
  const f = fixture();
  f.store.appendBridgeRecord("probe", `runtime:${A}`, { ok: true });
  expect(f.store.latestBridgeRecord("probe", `runtime:${A}`)).toEqual({ ok: true });
  for (const bad of ["a:b:c", ":x", "x:", "a b", "../x", ""])
    expect(() => f.store.appendBridgeRecord("probe", bad, {})).toThrow("invalid_read_id");
  expect(() => f.store.appendBridgeRecord("bad:kind", "x", {})).toThrow("invalid_read_id");
});
