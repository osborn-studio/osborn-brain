import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MachineBudget } from "../../src/cloud-machine/budget.ts";
import type { ProviderExecution, ProviderRequest } from "../../src/local-console/provider.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "budget-test-"));
  mkdirSync(path.join(root, "sources"));
  const store = new LocalConsoleStore({
    path: path.join(root, "db.sqlite"),
    snapshots: path.join(root, "sources"),
  });
  cleanups.push(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  // Synthetic test rates, never a provider price claim.
  const config = {
    id: "test",
    model: "deepseek-flash",
    limit_micro_cny: 20000,
    input_micro_cny_per_million: 1000000,
    output_micro_cny_per_million: 1000000,
    input_token_ceiling: 1000,
    tariff_version: "synthetic",
    tariff_source: "https://synthetic.test/tariff",
  };
  const request = {
    model: config.model,
    run_id: "run1",
    operation: "score",
    input_hash: "a".repeat(64),
  } as ProviderRequest;
  const reply = (usage: Record<string, number> | null, status = "succeeded") =>
    ({
      dispatched: true,
      rawReceipt: null,
      envelope: {
        ...request,
        schema_version: 1,
        started_at: "2026-01-01T00:00:00Z",
        finished_at: "2026-01-01T00:00:01Z",
        output: null,
        cost_usd: null,
        cost_basis: "unknown",
        error_class: null,
        provider: "deepseek-api",
        requested_model: config.model,
        actual_models: [config.model],
        usage,
        status,
        raw_receipt_hash: "b".repeat(64),
      },
    }) as ProviderExecution;
  return { store, config, request, reply, budget: new MachineBudget(store, config) };
}
test("reserves atomically before dispatch, denies replay after restart, and rejects overspend", () => {
  const f = fixture();
  f.budget.reserve(f.request);
  expect(f.budget.status().committed_micro_cny).toBe(9192);
  const restarted = new MachineBudget(f.store, f.config);
  expect(() => restarted.reserve(f.request)).toThrow("budget_dispatch_replay");
  restarted.reserve({ ...f.request, run_id: "run2" });
  expect(() => restarted.reserve({ ...f.request, run_id: "run3" })).toThrow("budget_exhausted");
  expect(restarted.status().committed_micro_cny).toBe(18384);
  expect(() => new MachineBudget(f.store, { ...f.config, limit_micro_cny: 999999 })).toThrow(
    "budget_config_conflict",
  );
});
test("known usage releases unused reservation once and does not assume cache discounts", () => {
  const f = fixture();
  f.budget.reserve(f.request);
  const reply = f.reply({ input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 100 });
  f.budget.settle(f.request, reply);
  f.budget.settle(f.request, reply);
  expect(f.budget.status().committed_micro_cny).toBe(300);
});
test("unknown outcome or mismatched receipt never refunds reservation", () => {
  for (const mode of ["unknown", "missing", "mismatched"]) {
    const f = fixture();
    f.budget.reserve(f.request);
    const reply = f.reply(
      mode === "missing" ? null : { input_tokens: 1, output_tokens: 1 },
      mode === "unknown" ? "outcome_unknown" : "succeeded",
    );
    if (mode === "mismatched") Object.assign(reply.envelope, { input_hash: "wrong" });
    f.budget.settle(f.request, reply);
    expect(f.budget.status().committed_micro_cny).toBe(9192);
  }
});
test("provider exceeding a configured token ceiling blocks subsequent dispatch", () => {
  const f = fixture();
  f.budget.reserve(f.request);
  f.budget.settle(f.request, f.reply({ input_tokens: 1001, output_tokens: 9000 }));
  expect(f.budget.status().committed_micro_cny).toBe(10001);
  expect(() => f.budget.reserve({ ...f.request, run_id: "next" })).toThrow(
    "budget_tariff_violation",
  );
});

test("changing budget ID cannot erase prior spend and reconciliation cannot decrease it", () => {
  const f = fixture();
  f.budget.reserve(f.request);
  expect(() => new MachineBudget(f.store, { ...f.config, id: "renamed" })).toThrow(
    "budget_rotation_requires_migration",
  );
  expect(() => f.budget.reconcile(9192, 0, "proof")).toThrow("budget_invalid_reconciliation");
  f.budget.reconcile(9192, 10000, "provider-statement-1");
  expect(f.budget.status().committed_micro_cny).toBe(10000);
});

test("dispatched result without reservation fails closed; blocked calls need no reservation", () => {
  const f = fixture();
  const result = f.reply(null);
  expect(() => f.budget.settle(f.request, result)).toThrow("budget_ledger_unavailable");
  expect(() => f.budget.settle(f.request, { ...result, dispatched: false })).not.toThrow();
  expect(f.budget.status().committed_micro_cny).toBe(0);
});
