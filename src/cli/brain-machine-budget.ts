#!/usr/bin/env bun
import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  type BudgetMigrationRequest,
  type MachineBudgetConfig,
  migrateMachineBudget,
} from "../cloud-machine/budget.ts";
import { UUID } from "../cloud-machine/transport.ts";
import { acquireInstanceLock, currentIdentity } from "../local-console/instance-lock.ts";
import { LocalConsoleStore } from "../local-console/store.ts";

// Explicit cloud budget migration (knowledge loop item 4). Operator-run, normally through
// ops/cloud/configure_machine.py --migrate-budget-file. No ambient defaults, no provider or network.
//   migrate --runtime-root <abs> --from <id> --to <budget.json> --carry committed|zero --evidence <id> [--user <uuid>] [--dry-run]
// --user selects the tenant whose budget (binding `runtime:<user>`) is migrated; one tenant's migration
// never touches another's ledger.
// --dry-run checks one read-only snapshot of the real database (safe while the service runs).
// A real run takes the runtime's own instance lock, so it refuses while the service is alive.
const VALUE_FLAGS = ["--runtime-root", "--from", "--to", "--carry", "--evidence"] as const;
const OPTIONAL_VALUE_FLAGS = ["--user"] as const;
const PUBLIC_ERRORS = new Set([
  "invalid_arguments",
  "invalid_budget",
  "budget_invalid_migration",
  "budget_id_reused",
  "budget_migration_conflict",
  "budget_migration_from_mismatch",
  "budget_migration_not_drained",
  "budget_migration_jobs_active",
  "budget_migration_calls_in_flight",
  "budget_migration_ledger_invalid",
  "budget_migration_reconciliation_required",
  "budget_migration_violation",
  "budget_migration_exceeds_limit",
  "journal_limit",
  "instance_active",
  "instance_liveness_unknown",
  "instance_lock_unsafe",
  "unsafe_path",
  "runtime_unavailable",
]);
export const BUDGET_EXIT_CODES = {
  ok: 0,
  invalid_arguments: 2,
  refused: 3,
  unavailable: 4,
} as const;

function parse(args: readonly string[]) {
  if (args[0] !== "migrate") throw new Error("invalid_arguments");
  const values = new Map<string, string>();
  let dryRun = false;
  for (let i = 1; i < args.length; i++) {
    const key = args[i] ?? "";
    if (key === "--dry-run" && !dryRun) {
      dryRun = true;
      continue;
    }
    const value = args[i + 1];
    if (
      !([...VALUE_FLAGS, ...OPTIONAL_VALUE_FLAGS] as readonly string[]).includes(key) ||
      values.has(key) ||
      !value ||
      value.startsWith("--")
    )
      throw new Error("invalid_arguments");
    values.set(key, value);
    i++;
  }
  if (VALUE_FLAGS.some((key) => !values.has(key))) throw new Error("invalid_arguments");
  const root = values.get("--runtime-root") as string;
  const toFile = values.get("--to") as string;
  if (!path.isAbsolute(root) || !path.isAbsolute(toFile)) throw new Error("invalid_arguments");
  let to: MachineBudgetConfig;
  try {
    if (lstatSync(toFile).isSymbolicLink() || !lstatSync(toFile).isFile())
      throw new Error("invalid_arguments");
    to = JSON.parse(readFileSync(toFile, "utf8"));
  } catch {
    throw new Error("invalid_arguments");
  }
  const user = values.get("--user");
  if (user !== undefined && !UUID.test(user)) throw new Error("invalid_arguments");
  return {
    root,
    dryRun,
    user,
    request: {
      from: values.get("--from"),
      to,
      carry: values.get("--carry"),
      evidence: values.get("--evidence"),
    } as BudgetMigrationRequest,
  };
}

export function runBudgetCli(
  args: readonly string[],
  lock: typeof acquireInstanceLock = acquireInstanceLock,
): { exitCode: number; output: string } {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch {
    return {
      exitCode: BUDGET_EXIT_CODES.invalid_arguments,
      output: JSON.stringify({ ok: false, error: "invalid_arguments" }),
    };
  }
  const database = path.join(parsed.root, "brain.sqlite");
  const snapshots = path.join(parsed.root, "sources");
  let release: (() => unknown) | undefined;
  let store: LocalConsoleStore | undefined;
  try {
    if (!existsSync(database) || lstatSync(database).isSymbolicLink())
      throw new Error("runtime_unavailable");
    if (parsed.dryRun) {
      store = new LocalConsoleStore({ path: database, snapshots, readonly: true });
    } else {
      release = lock(parsed.root, currentIdentity()).release;
      store = new LocalConsoleStore({ path: database, snapshots });
    }
    const result = migrateMachineBudget(store, parsed.request, {
      dryRun: parsed.dryRun,
      ...(parsed.user ? { user: parsed.user } : {}),
    });
    return { exitCode: BUDGET_EXIT_CODES.ok, output: JSON.stringify({ ok: true, ...result }) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const code = PUBLIC_ERRORS.has(message) ? message : "migration_failed";
    const exitCode =
      code === "runtime_unavailable" || code === "migration_failed"
        ? BUDGET_EXIT_CODES.unavailable
        : BUDGET_EXIT_CODES.refused;
    return { exitCode, output: JSON.stringify({ ok: false, error: code }) };
  } finally {
    store?.close();
    release?.();
  }
}

if (import.meta.main) {
  const { exitCode, output } = runBudgetCli(process.argv.slice(2));
  (exitCode === 0 ? console.log : console.error)(output);
  process.exitCode = exitCode;
}
