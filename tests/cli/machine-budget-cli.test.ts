import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BUDGET_EXIT_CODES, runBudgetCli } from "../../src/cli/brain-machine-budget.ts";
import { MachineBudget } from "../../src/cloud-machine/budget.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});
const base = {
  id: "old",
  model: "deepseek-flash",
  limit_micro_cny: 100000,
  input_micro_cny_per_million: 1000000,
  output_micro_cny_per_million: 1000000,
  input_token_ceiling: 1000,
  tariff_version: "synthetic",
  tariff_source: "https://synthetic.test/tariff",
};
function runtimeRoot({ drained = true } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "budget-cli-")));
  mkdirSync(path.join(root, "sources"), { mode: 0o700 });
  const store = new LocalConsoleStore({
    path: path.join(root, "brain.sqlite"),
    snapshots: path.join(root, "sources"),
  });
  const budget = new MachineBudget(store, base);
  budget.markStartup();
  if (drained) {
    store.setPaused(true);
    store.appendBridgeRecord("cloud_machine_control", "admission", { stopped: true });
    budget.reconcile(0, 0, "provider-usage");
  }
  store.close();
  const to = path.join(root, "next.json");
  writeFileSync(to, JSON.stringify({ ...base, id: "new", limit_micro_cny: 300000 }));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return { root, to };
}
const args = (r: { root: string; to: string }, extra: string[] = []) => [
  "migrate",
  "--runtime-root",
  r.root,
  "--from",
  "old",
  "--to",
  r.to,
  "--carry",
  "committed",
  "--evidence",
  "migration-1",
  ...extra,
];
const binding = (root: string) => {
  const store = new LocalConsoleStore({
    path: path.join(root, "brain.sqlite"),
    snapshots: path.join(root, "sources"),
    readonly: true,
  });
  try {
    return store.latestBridgeRecord("machine_budget_binding", "runtime");
  } finally {
    store.close();
  }
};

test("dry run reads a snapshot and writes nothing; the real run migrates and is idempotent", () => {
  const r = runtimeRoot();
  const dry = runBudgetCli(args(r, ["--dry-run"]));
  expect(dry.exitCode).toBe(0);
  expect(JSON.parse(dry.output)).toMatchObject({
    ok: true,
    status: "dry_run",
    from: "old",
    to: "new",
    carried_committed: 0,
  });
  expect(binding(r.root)).toEqual({ id: "old" });
  const real = runBudgetCli(args(r));
  expect(JSON.parse(real.output)).toMatchObject({ ok: true, status: "migrated" });
  expect(binding(r.root)).toMatchObject({ id: "new", previous: "old" });
  expect(JSON.parse(runBudgetCli(args(r)).output)).toMatchObject({
    ok: true,
    status: "already_migrated",
  });
});

test("refusals are fixed codes with exit 3 and leave the ledger unchanged", () => {
  const r = runtimeRoot({ drained: false });
  const out = runBudgetCli(args(r));
  expect(out.exitCode).toBe(BUDGET_EXIT_CODES.refused);
  expect(JSON.parse(out.output)).toEqual({ ok: false, error: "budget_migration_not_drained" });
  expect(binding(r.root)).toEqual({ id: "old" });
});

test("a live service holding the instance lock blocks the real run but not the dry run", () => {
  const r = runtimeRoot();
  const busy = () => {
    throw new Error("instance_active");
  };
  expect(JSON.parse(runBudgetCli(args(r), busy as never).output)).toEqual({
    ok: false,
    error: "instance_active",
  });
  expect(runBudgetCli(args(r, ["--dry-run"]), busy as never).exitCode).toBe(0);
});

test("argument validation", () => {
  const r = runtimeRoot();
  for (const bad of [
    [],
    ["migrate"],
    args(r).slice(0, -2),
    [...args(r), "--unknown", "x"],
    args(r).map((a) => (a === r.root ? "relative/root" : a)),
    [...args(r), "--dry-run", "--dry-run"],
    args(r).map((a) => (a === r.to ? path.join(r.root, "missing.json") : a)),
  ]) {
    expect(runBudgetCli(bad).exitCode).toBe(BUDGET_EXIT_CODES.invalid_arguments);
  }
  const missing = { root: path.join(r.root, "nope"), to: r.to };
  expect(JSON.parse(runBudgetCli(args(missing, ["--dry-run"])).output)).toEqual({
    ok: false,
    error: "runtime_unavailable",
  });
});

test("--user migrates only that tenant's budget binding", () => {
  const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "budget-cli-user-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "sources"), { mode: 0o700 });
  const store = new LocalConsoleStore({
    path: path.join(root, "brain.sqlite"),
    snapshots: path.join(root, "sources"),
  });
  const budget = new MachineBudget(store, base, A);
  budget.markStartup();
  store.setPaused(true);
  store.appendBridgeRecord("cloud_machine_control", "admission", { stopped: true });
  budget.reconcile(0, 0, "provider-usage");
  store.close();
  const to = path.join(root, "next.json");
  writeFileSync(to, JSON.stringify({ ...base, id: "new", limit_micro_cny: 300000 }));
  const r = { root, to };
  expect(runBudgetCli(args(r, ["--user", "not-a-uuid"])).exitCode).toBe(
    BUDGET_EXIT_CODES.invalid_arguments,
  );
  // Without --user the plain `runtime` binding does not exist for this tenant ledger.
  expect(runBudgetCli(args(r)).exitCode).toBe(BUDGET_EXIT_CODES.refused);
  const done = runBudgetCli(args(r, ["--user", A]));
  expect(done.exitCode).toBe(BUDGET_EXIT_CODES.ok);
  expect(JSON.parse(done.output)).toMatchObject({
    ok: true,
    status: "migrated",
    from: "old",
    to: "new",
  });
  expect(binding(root)).toBeDefined();
  expect(runBudgetCli(args(r, ["--user", A, "--dry-run"])).output).toContain("already_migrated");
});
