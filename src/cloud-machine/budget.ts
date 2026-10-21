import { hashBytes } from "../capture/local-source.ts";
import type { ProviderExecution, ProviderRequest } from "../local-console/provider.ts";
import type { LocalConsoleStore } from "../local-console/store.ts";
import { isBrainModel } from "./models.ts";
import { machineDigest } from "./projection.ts";

/** Operator-reviewed CNY tariff; values are micro-CNY per million tokens.
 * Context ceiling must be the provider's enforced input ceiling, not an estimate.
 * No live price is inferred, and computed amounts are estimates, not invoices. */
export interface MachineBudgetConfig {
  id: string;
  model: string;
  limit_micro_cny: number;
  input_micro_cny_per_million: number;
  output_micro_cny_per_million: number;
  input_token_ceiling: number;
  tariff_version: string;
  tariff_source: string;
  /** Derived worst-case spend of one article (two paid calls); exported to PA (spec 7.3).
   * Not part of the budget identity: adding it never conflicts with a persisted config. */
  per_article_bound_micro_cny?: number;
}
const integer = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
/** Requests use max_tokens 8192, but a truncated response reports one more completion token. */
export const MAX_REPORTED_OUTPUT_TOKENS = 8193;
function callCeiling(config: MachineBudgetConfig): bigint {
  return (
    (BigInt(config.input_token_ceiling) * BigInt(config.input_micro_cny_per_million) +
      BigInt(MAX_REPORTED_OUTPUT_TOKENS) * BigInt(config.output_micro_cny_per_million) +
      999999n) /
    1000000n
  );
}
/** Worst case of one article: the admission rule reserves two paid calls (see canStart). */
export function perArticleBound(config: MachineBudgetConfig): number {
  const value = 2n * callCeiling(config);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
}
/** Changes whenever the tariff or ceilings behind the bound change. */
export function boundVersion(config: MachineBudgetConfig): string {
  return hashBytes(
    [
      "article-bound-v1",
      config.tariff_version,
      config.input_micro_cny_per_million,
      config.output_micro_cny_per_million,
      config.input_token_ceiling,
      MAX_REPORTED_OUTPUT_TOKENS,
    ].join("|"),
  ).slice(0, 16);
}
/** Budget identity: the persisted config record never includes derived fields. */
export function budgetIdentity(
  config: MachineBudgetConfig,
): Omit<MachineBudgetConfig, "per_article_bound_micro_cny"> {
  const { per_article_bound_micro_cny: _derived, ...identity } = config;
  return identity;
}
export function validBudgetConfig(config: MachineBudgetConfig): boolean {
  return (
    !!config &&
    typeof config === "object" &&
    typeof config.id === "string" &&
    /^[a-zA-Z0-9_-]{1,80}$/.test(config.id) &&
    isBrainModel(config.model) &&
    [
      config.limit_micro_cny,
      config.input_micro_cny_per_million,
      config.output_micro_cny_per_million,
      config.input_token_ceiling,
    ].every(integer) &&
    typeof config.tariff_version === "string" &&
    !!config.tariff_version &&
    typeof config.tariff_source === "string" &&
    config.tariff_source.startsWith("https://") &&
    (config.per_article_bound_micro_cny === undefined ||
      config.per_article_bound_micro_cny === perArticleBound(config))
  );
}
// Every record kind that marks a budget id as used.
const BUDGET_KINDS = [
  "machine_budget_config",
  "machine_budget_total",
  "machine_budget_migration",
  "machine_budget_closed",
  "machine_budget_violation",
  "machine_budget_reconciliation",
  "machine_budget_reconciliation_required",
] as const;
const CALL_STATES = new Set(["reserved", "estimated", "unknown"]);
const ACTIVE_PHASES = new Set(["claiming", "claimed", "running"]);
const LEDGER_LIMIT = 200000;
export class MachineBudget {
  constructor(
    readonly store: LocalConsoleStore,
    readonly config: MachineBudgetConfig,
  ) {
    if (!validBudgetConfig(config)) throw new Error("invalid_budget");
    this.store.bridgeTransaction(() => {
      const binding = this.store.latestBridgeRecord("machine_budget_binding", "runtime");
      if (
        !binding &&
        this.store.latestBridgeRecordsByKind("machine_budget_config", LEDGER_LIMIT).length
      )
        throw new Error("budget_history_without_binding");
      if (binding && binding.id !== config.id)
        throw new Error("budget_rotation_requires_migration");
      const migration = this.store.latestBridgeRecord("machine_budget_migration", config.id);
      if (
        migration &&
        (binding?.migration !== machineDigest(migration) ||
          binding?.previous !== migration.from ||
          migration.to_config_digest !== machineDigest(budgetIdentity(config)) ||
          !this.store.latestBridgeRecord("machine_budget_closed", String(migration.from)))
      )
        throw new Error("budget_migration_mismatch");
      if (!binding)
        this.store.appendBridgeRecord("machine_budget_binding", "runtime", { id: config.id });
      const prior = this.store.latestBridgeRecord("machine_budget_config", config.id);
      if (prior && machineDigest(prior) !== machineDigest(budgetIdentity(config)))
        throw new Error("budget_config_conflict");
      if (!prior)
        this.store.appendBridgeRecord("machine_budget_config", config.id, {
          ...budgetIdentity(config),
        });
    });
  }
  private amount(input: number, output: number) {
    const value =
      (BigInt(input) * BigInt(this.config.input_micro_cny_per_million) +
        BigInt(output) * BigInt(this.config.output_micro_cny_per_million) +
        999999n) /
      1000000n;
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
    return Number(value);
  }
  private key(request: ProviderRequest) {
    return machineDigest({
      budget: this.config.id,
      run: request.run_id,
      operation: request.operation,
      input: request.input_hash,
    });
  }
  status() {
    const value = this.store.latestBridgeRecord("machine_budget_total", this.config.id);
    return {
      budget_id: this.config.id,
      currency: "CNY",
      committed_micro_cny: Number(value?.committed ?? 0),
      limit_micro_cny: this.config.limit_micro_cny,
    };
  }
  /** Called in the synchronous dispatch fence. Repeated dispatch is denied, even after restart. */
  reconcile(expected: number, accounted: number, evidence: string) {
    if (
      !Number.isSafeInteger(expected) ||
      !Number.isSafeInteger(accounted) ||
      accounted < expected ||
      expected < 0 ||
      typeof evidence !== "string" ||
      !/^[a-zA-Z0-9_-]{1,120}$/.test(evidence)
    )
      throw new Error("budget_invalid_reconciliation");
    this.store.bridgeTransaction(() => {
      if (this.status().committed_micro_cny !== expected)
        throw new Error("budget_reconciliation_conflict");
      this.store.appendBridgeRecord("machine_budget_reconciliation", this.config.id, {
        expected,
        accounted,
        evidence,
      });
      this.store.appendBridgeRecord("machine_budget_total", this.config.id, {
        committed: accounted,
      });
    });
  }
  /** Each start requires a fresh operator reconciliation (also before any budget migration). */
  markStartup() {
    this.store.appendBridgeRecord("machine_budget_reconciliation_required", this.config.id, {
      at: new Date().toISOString(),
    });
  }
  private blocked() {
    const previous = this.store.latestBridgeRecord("machine_budget_binding", "runtime")?.previous;
    return (
      !!this.store.latestBridgeRecord("machine_budget_violation", this.config.id) ||
      (typeof previous === "string" &&
        !!this.store.latestBridgeRecord("machine_budget_violation", previous))
    );
  }
  canStart() {
    return (
      !this.blocked() &&
      !this.store.latestBridgeRecord("machine_budget_closed", this.config.id) &&
      BigInt(this.status().committed_micro_cny) +
        2n * BigInt(this.amount(this.config.input_token_ceiling, MAX_REPORTED_OUTPUT_TOKENS)) <=
        BigInt(this.config.limit_micro_cny)
    );
  }
  reserve(request: ProviderRequest) {
    if (request.model !== this.config.model) throw new Error("budget_model_conflict");
    const reserved = this.amount(this.config.input_token_ceiling, MAX_REPORTED_OUTPUT_TOKENS);
    this.store.bridgeTransaction(() => {
      const key = this.key(request);
      if (this.store.latestBridgeRecord("machine_budget_call", key))
        throw new Error("budget_dispatch_replay");
      if (this.store.latestBridgeRecord("machine_budget_closed", this.config.id))
        throw new Error("budget_closed");
      if (this.blocked()) throw new Error("budget_tariff_violation");
      const next = this.status().committed_micro_cny + reserved;
      if (!Number.isSafeInteger(next) || next > this.config.limit_micro_cny)
        throw new Error("budget_exhausted");
      this.store.appendBridgeRecord("machine_budget_call", key, {
        reserved,
        state: "reserved",
        input_hash: request.input_hash,
        budget: this.config.id,
      });
      this.store.appendBridgeRecord("machine_budget_total", this.config.id, { committed: next });
    });
  }
  settle(request: ProviderRequest, result: ProviderExecution) {
    this.store.bridgeTransaction(() => {
      const key = this.key(request);
      const prior = this.store.latestBridgeRecord("machine_budget_call", key);
      if (!prior && result.dispatched) throw new Error("budget_ledger_unavailable");
      if (prior?.state !== "reserved") return;
      const env = result.envelope,
        usage = env.usage;
      const input = usage?.input_tokens,
        output = usage?.output_tokens;
      if (
        (typeof input === "number" && input > this.config.input_token_ceiling) ||
        (typeof output === "number" && output > MAX_REPORTED_OUTPUT_TOKENS)
      )
        this.store.appendBridgeRecord("machine_budget_violation", this.config.id, {
          exceeded: true,
        });
      const known =
        result.dispatched &&
        env.run_id === request.run_id &&
        env.operation === request.operation &&
        env.input_hash === request.input_hash &&
        env.requested_model === request.model &&
        env.provider === "deepseek-api" &&
        Array.isArray(env.actual_models) &&
        env.actual_models.length === 1 &&
        env.actual_models[0] === this.config.model &&
        Number.isSafeInteger(input) &&
        Number(input) >= 0 &&
        Number(input) <= this.config.input_token_ceiling &&
        Number.isSafeInteger(output) &&
        Number(output) >= 0 &&
        Number(output) <= MAX_REPORTED_OUTPUT_TOKENS &&
        env.status !== "outcome_unknown";
      // Unknown outcomes keep their full reserve; cache discounts are deliberately not assumed.
      const validUsage =
        Number.isSafeInteger(input) &&
        Number(input) >= 0 &&
        Number.isSafeInteger(output) &&
        Number(output) >= 0;
      const reported = validUsage ? this.amount(Number(input), Number(output)) : 0;
      const charged = known ? reported : Math.max(Number(prior.reserved), reported);
      this.store.appendBridgeRecord("machine_budget_call", key, {
        ...prior,
        state: known ? "estimated" : "unknown",
        accounted: charged,
        usage: usage ?? null,
        receipt_hash: env.raw_receipt_hash,
      });
      this.store.appendBridgeRecord("machine_budget_total", this.config.id, {
        committed: Math.min(
          Number.MAX_SAFE_INTEGER,
          this.status().committed_micro_cny - Number(prior.reserved) + charged,
        ),
      });
    });
  }
}

export interface BudgetMigrationRequest {
  from: string;
  to: MachineBudgetConfig;
  carry: "committed" | "zero";
  evidence: string;
}
export interface BudgetMigrationResult {
  status: "migrated" | "already_migrated" | "dry_run";
  from: string;
  to: string;
  carry: "committed" | "zero";
  from_committed: number;
  carried_committed: number;
}
/**
 * Explicit budget rotation (knowledge loop item 4). Only a drained, paused runtime whose spend was
 * reconciled with external evidence after its last start and after every call may move to a new,
 * never-used budget id. Append-only; one transaction; nothing is written on refusal. dryRun checks
 * a consistent read snapshot (also on a read-only store) and writes nothing.
 */
export function migrateMachineBudget(
  store: LocalConsoleStore,
  request: BudgetMigrationRequest,
  { dryRun = false }: { dryRun?: boolean } = {},
): BudgetMigrationResult {
  const { from, to, carry, evidence } = request ?? ({} as BudgetMigrationRequest);
  if (
    typeof from !== "string" ||
    !/^[a-zA-Z0-9_-]{1,80}$/.test(from) ||
    (carry !== "committed" && carry !== "zero") ||
    typeof evidence !== "string" ||
    !/^[a-zA-Z0-9_-]{1,120}$/.test(evidence)
  )
    throw new Error("budget_invalid_migration");
  if (!validBudgetConfig(to)) throw new Error("invalid_budget");
  const toDigest = machineDigest(budgetIdentity(to));
  const plan = (): BudgetMigrationResult & { records?: [string, string, object][] } => {
    if (to.id === from) throw new Error("budget_id_reused");
    const binding = store.latestBridgeRecord("machine_budget_binding", "runtime");
    // Idempotency first: a completed identical request is recognised before first-time checks.
    if (binding?.id === to.id) {
      const done = store.latestBridgeRecord("machine_budget_migration", to.id);
      if (
        done &&
        done.from === from &&
        done.carry === carry &&
        done.evidence === evidence &&
        done.to_config_digest === toDigest
      )
        return {
          status: "already_migrated",
          from,
          to: to.id,
          carry,
          from_committed: Number(done.from_committed),
          carried_committed: Number(done.carried_committed),
        };
      throw new Error("budget_migration_conflict");
    }
    if (BUDGET_KINDS.some((kind) => store.latestBridgeRecord(kind, to.id)))
      throw new Error("budget_id_reused");
    const fromConfig = store.latestBridgeRecord("machine_budget_config", from);
    if (!binding || binding.id !== from || !fromConfig)
      throw new Error("budget_migration_from_mismatch");
    if (
      !store.isPaused() ||
      store.latestBridgeRecord("cloud_machine_control", "admission")?.stopped !== true
    )
      throw new Error("budget_migration_not_drained");
    if (store.latestMachineStates().some((state) => ACTIVE_PHASES.has(String(state.phase))))
      throw new Error("budget_migration_jobs_active");
    const calls = store.latestBridgeRecordsByKind("machine_budget_call", LEDGER_LIMIT);
    if (calls.some((call) => !CALL_STATES.has(String(call.record.state))))
      throw new Error("budget_migration_ledger_invalid");
    if (calls.some((call) => call.record.state === "reserved"))
      throw new Error("budget_migration_calls_in_flight");
    const reconciled = store.latestBridgeOffset("machine_budget_reconciliation", from);
    const required = store.latestBridgeOffset("machine_budget_reconciliation_required", from) ?? -1;
    let lastCall = -1;
    for (const call of calls) if (call.offset > lastCall) lastCall = call.offset;
    if (reconciled === null || reconciled < required || reconciled < lastCall)
      throw new Error("budget_migration_reconciliation_required");
    if (store.latestBridgeRecord("machine_budget_violation", from))
      throw new Error("budget_migration_violation");
    const fromCommitted = Number(
      store.latestBridgeRecord("machine_budget_total", from)?.committed ?? 0,
    );
    if (!Number.isSafeInteger(fromCommitted) || fromCommitted < 0)
      throw new Error("budget_migration_ledger_invalid");
    const carried = carry === "committed" ? fromCommitted : 0;
    if (carried > to.limit_micro_cny) throw new Error("budget_migration_exceeds_limit");
    const migration = {
      from,
      to: to.id,
      carry,
      from_committed: fromCommitted,
      carried_committed: carried,
      from_config_digest: machineDigest(fromConfig),
      to_config_digest: toDigest,
      evidence,
    };
    return {
      status: dryRun ? "dry_run" : "migrated",
      from,
      to: to.id,
      carry,
      from_committed: fromCommitted,
      carried_committed: carried,
      records: [
        ["machine_budget_closed", from, { to: to.id, committed: fromCommitted }],
        ["machine_budget_migration", to.id, migration],
        ["machine_budget_config", to.id, { ...budgetIdentity(to) }],
        ["machine_budget_total", to.id, { committed: carried }],
        [
          "machine_budget_binding",
          "runtime",
          { id: to.id, previous: from, migration: machineDigest(migration) },
        ],
      ],
    };
  };
  const result = dryRun
    ? store.bridgeReadSnapshot(plan)
    : store.bridgeTransaction(() => {
        const planned = plan();
        if (planned.status === "migrated")
          for (const [kind, id, record] of planned.records ?? [])
            store.appendBridgeRecord(kind, id, record);
        return planned;
      });
  const { records: _records, ...summary } = result;
  return summary;
}
