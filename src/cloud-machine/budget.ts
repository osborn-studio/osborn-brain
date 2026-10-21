import { hashBytes } from "../capture/local-source.ts";
import type { ProviderExecution, ProviderRequest } from "../local-console/provider.ts";
import type { LocalConsoleStore } from "../local-console/store.ts";
import { isBrainModel } from "./models.ts";
import { machineDigest } from "./projection.ts";
import { type MachineUsage, UUID } from "./transport.ts";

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
/** Identity comparisons ignore the owning user: it is attribution, not part of the budget. */
const withoutUser = <T extends Record<string, unknown>>(record: T) => {
  const { user: _user, ...rest } = record;
  return rest;
};
export interface JobRef {
  job_id: string;
  attempt: number;
}
export class MachineBudget {
  /** Binding key: `runtime:<user>` in tenant mode, the historical `runtime` otherwise. */
  readonly bindingKey: string;
  constructor(
    readonly store: LocalConsoleStore,
    readonly config: MachineBudgetConfig,
    readonly user?: string,
  ) {
    if (!validBudgetConfig(config)) throw new Error("invalid_budget");
    if (user !== undefined && !UUID.test(user)) throw new Error("invalid_budget");
    this.bindingKey = user ? `runtime:${user}` : "runtime";
    this.store.bridgeTransaction(() => {
      let binding = this.store.latestBridgeRecord("machine_budget_binding", this.bindingKey);
      if (!binding && user) binding = this.#adoptLegacy();
      if (
        !binding &&
        this.store.latestBridgeRecordsByKind("machine_budget_config", LEDGER_LIMIT).length
      ) {
        // A tenant joining a ledger that already serves other budgets starts clean; only a
        // pre-tenant ledger (no per-user binding anywhere) is an unbound history.
        const anyTenant = this.store
          .latestBridgeRecordsByKind("machine_budget_binding", LEDGER_LIMIT)
          .some((b) => b.id.startsWith("runtime:"));
        if (!user || !anyTenant) throw new Error("budget_history_without_binding");
      }
      if (binding && binding.id !== config.id)
        throw new Error("budget_rotation_requires_migration");
      const owner = this.store.latestBridgeRecord("machine_budget_config", config.id)?.user;
      if (user && owner !== undefined && owner !== user) throw new Error("budget_user_mismatch");
      const migration = this.store.latestBridgeRecord("machine_budget_migration", config.id);
      if (
        migration &&
        (binding?.migration !== machineDigest(withoutUser(migration)) ||
          binding?.previous !== migration.from ||
          migration.to_config_digest !== machineDigest(budgetIdentity(config)) ||
          !this.store.latestBridgeRecord("machine_budget_closed", String(migration.from)))
      )
        throw new Error("budget_migration_mismatch");
      if (!binding) this.#append("machine_budget_binding", this.bindingKey, { id: config.id });
      const prior = this.store.latestBridgeRecord("machine_budget_config", config.id);
      if (prior && machineDigest(withoutUser(prior)) !== machineDigest(budgetIdentity(config)))
        throw new Error("budget_config_conflict");
      if (!prior) this.#append("machine_budget_config", config.id, { ...budgetIdentity(config) });
    });
  }
  /** Every record is attributed to its user in tenant mode (spec 7.3). */
  #append(kind: string, id: string, record: Record<string, unknown>) {
    this.store.appendBridgeRecord(kind, id, this.user ? { ...record, user: this.user } : record);
  }
  /**
   * One-time, idempotent, verified upgrade of the pre-tenant ledger: the budget bound to the plain
   * `runtime` key belongs to the legacy owner. Its latest records are re-appended with `user`.
   */
  #adoptLegacy(): Record<string, unknown> | null {
    const legacy = this.store.latestBridgeRecord("machine_budget_binding", "runtime");
    if (!legacy || legacy.id !== this.config.id || !this.user) return null;
    // Already attributed to some tenant (this one never reaches here with a binding): not ours.
    if (this.store.latestBridgeRecord("machine_budget_config", this.config.id)?.user !== undefined)
      return null;
    const before = {
      total: this.store.latestBridgeRecord("machine_budget_total", this.config.id),
      calls: this.store
        .latestBridgeRecordsByKind("machine_budget_call", LEDGER_LIMIT)
        .filter((c) => c.record.budget === this.config.id),
    };
    for (const kind of [
      "machine_budget_config",
      "machine_budget_total",
      "machine_budget_migration",
      "machine_budget_closed",
      "machine_budget_violation",
      "machine_budget_reconciliation",
      "machine_budget_reconciliation_required",
    ]) {
      const record = this.store.latestBridgeRecord(kind, this.config.id);
      if (record && record.user === undefined) this.#append(kind, this.config.id, record);
    }
    for (const call of before.calls)
      if (call.record.user === undefined) this.#append("machine_budget_call", call.id, call.record);
    // The chain behind a migrated budget stays attributable too.
    const previous = legacy.previous;
    if (typeof previous === "string") {
      for (const kind of ["machine_budget_closed", "machine_budget_violation"]) {
        const record = this.store.latestBridgeRecord(kind, previous);
        if (record && record.user === undefined) this.#append(kind, previous, record);
      }
    }
    const binding = withoutUser(legacy);
    this.#append("machine_budget_binding", this.bindingKey, binding);
    const after = this.store.latestBridgeRecord("machine_budget_total", this.config.id);
    const calls = this.store
      .latestBridgeRecordsByKind("machine_budget_call", LEDGER_LIMIT)
      .filter((c) => c.record.budget === this.config.id);
    if (
      Number(after?.committed ?? 0) !== Number(before.total?.committed ?? 0) ||
      calls.length !== before.calls.length ||
      calls.some((c) => c.record.user !== this.user)
    )
      throw new Error("budget_upgrade_mismatch");
    return this.store.latestBridgeRecord("machine_budget_binding", this.bindingKey);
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
      this.#append("machine_budget_reconciliation", this.config.id, {
        expected,
        accounted,
        evidence,
      });
      this.#append("machine_budget_total", this.config.id, {
        committed: accounted,
      });
    });
  }
  /** Each start requires a fresh operator reconciliation (also before any budget migration). */
  markStartup() {
    this.#append("machine_budget_reconciliation_required", this.config.id, {
      at: new Date().toISOString(),
    });
  }
  private blocked() {
    const previous = this.store.latestBridgeRecord(
      "machine_budget_binding",
      this.bindingKey,
    )?.previous;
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
  reserve(request: ProviderRequest, ref?: JobRef) {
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
      this.#append("machine_budget_call", key, {
        reserved,
        state: "reserved",
        input_hash: request.input_hash,
        budget: this.config.id,
        ...(ref ? { job_id: ref.job_id, attempt: ref.attempt } : {}),
      });
      this.#append("machine_budget_total", this.config.id, { committed: next });
      if (ref)
        this.#jobCall(ref, { key, input_tokens: 0, output_tokens: 0, cost_micro_cny: reserved });
    });
  }
  /** One per-job record of every paid call, latest wins; the source of `usage` (spec 4). */
  #jobCall(
    ref: JobRef,
    call: { key: string; input_tokens: number; output_tokens: number; cost_micro_cny: number },
  ) {
    const id = `${ref.job_id}:${ref.attempt}`;
    const prior = this.store.latestBridgeRecord("machine_budget_job", id);
    const previous = prior?.calls;
    const calls: { key: string }[] = Array.isArray(previous) ? [...previous] : [];
    const index = calls.findIndex((c) => c.key === call.key);
    if (index >= 0) calls[index] = call;
    else calls.push(call);
    this.#append("machine_budget_job", id, {
      budget: this.config.id,
      job_id: ref.job_id,
      attempt: ref.attempt,
      calls,
    });
  }
  /**
   * The per-article usage statement for PA (spec 4): one entry per paid call, costs as accounted by
   * this ledger (reserve for unknown outcomes), tied to the bound version it was priced against.
   * Null when no paid call was recorded for this attempt.
   */
  jobUsage(ref: JobRef, basisVersion: string): MachineUsage | null {
    const record = this.store.latestBridgeRecord(
      "machine_budget_job",
      `${ref.job_id}:${ref.attempt}`,
    );
    // Another budget's statement for the same job id is never ours.
    if (!record || record.budget !== this.config.id || !Array.isArray(record.calls)) return null;
    const calls = (
      record.calls as { input_tokens: number; output_tokens: number; cost_micro_cny: number }[]
    ).map((c) => ({
      input_tokens: c.input_tokens,
      output_tokens: c.output_tokens,
      cost_micro_cny: c.cost_micro_cny,
    }));
    return {
      calls,
      total_micro_cny: calls.reduce((sum, c) => sum + c.cost_micro_cny, 0),
      basis_version: basisVersion,
    };
  }
  /** The bound PA reserves per article, with the version behind it. */
  articleBound() {
    return { micro_cny: perArticleBound(this.config), version: boundVersion(this.config) };
  }
  settle(request: ProviderRequest, result: ProviderExecution, ref?: JobRef) {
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
        this.#append("machine_budget_violation", this.config.id, {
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
      this.#append("machine_budget_call", key, {
        ...prior,
        state: known ? "estimated" : "unknown",
        accounted: charged,
        usage: usage ?? null,
        receipt_hash: env.raw_receipt_hash,
      });
      this.#append("machine_budget_total", this.config.id, {
        committed: Math.min(
          Number.MAX_SAFE_INTEGER,
          this.status().committed_micro_cny - Number(prior.reserved) + charged,
        ),
      });
      const jobRef =
        ref ??
        (typeof prior.job_id === "string" && Number.isSafeInteger(prior.attempt)
          ? { job_id: prior.job_id, attempt: Number(prior.attempt) }
          : undefined);
      if (jobRef)
        this.#jobCall(jobRef, {
          key,
          input_tokens: validUsage ? Number(input) : 0,
          output_tokens: validUsage ? Number(output) : 0,
          cost_micro_cny: charged,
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
  { dryRun = false, user }: { dryRun?: boolean; user?: string } = {},
): BudgetMigrationResult {
  if (user !== undefined && !UUID.test(user)) throw new Error("budget_invalid_migration");
  const bindingKey = user ? `runtime:${user}` : "runtime";
  const tag = <T extends object>(record: T) => (user ? { ...record, user } : record);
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
    const binding = store.latestBridgeRecord("machine_budget_binding", bindingKey);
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
    const stopped = (id: string) =>
      store.latestBridgeRecord("cloud_machine_control", id)?.stopped === true;
    if (!store.isPaused() || !(stopped("admission") || (user && stopped(`admission:${user}`))))
      throw new Error("budget_migration_not_drained");
    // A state without a user predates tenants: it may belong to anyone, so it blocks everyone.
    if (
      store
        .latestMachineStates()
        .some(
          (state) =>
            ACTIVE_PHASES.has(String(state.phase)) &&
            (!user || state.user === undefined || state.user === user),
        )
    )
      throw new Error("budget_migration_jobs_active");
    const calls = store
      .latestBridgeRecordsByKind("machine_budget_call", LEDGER_LIMIT)
      .filter((call) => !user || call.record.budget === from);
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
        ["machine_budget_closed", from, tag({ to: to.id, committed: fromCommitted })],
        ["machine_budget_migration", to.id, tag(migration)],
        ["machine_budget_config", to.id, tag({ ...budgetIdentity(to) })],
        ["machine_budget_total", to.id, tag({ committed: carried })],
        [
          "machine_budget_binding",
          bindingKey,
          tag({ id: to.id, previous: from, migration: machineDigest(migration) }),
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
