import type { ProviderExecution, ProviderRequest } from "../local-console/provider.ts";
import type { LocalConsoleStore } from "../local-console/store.ts";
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
}
const integer = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
/** Requests use max_tokens 8192 (pinned by the egress relay), but a response cut off there is
 * reported with one more completion token (observed 2026-09-29). The ledger reserves, admits
 * and settles against the largest count max_tokens can produce; anything above is a violation. */
export const MAX_REPORTED_OUTPUT_TOKENS = 8193;
export class MachineBudget {
  constructor(
    readonly store: LocalConsoleStore,
    readonly config: MachineBudgetConfig,
  ) {
    if (
      !/^[a-zA-Z0-9_-]{1,80}$/.test(config.id) ||
      !["deepseek-flash", "deepseek-v4-pro"].includes(config.model) ||
      ![
        config.limit_micro_cny,
        config.input_micro_cny_per_million,
        config.output_micro_cny_per_million,
        config.input_token_ceiling,
      ].every(integer) ||
      !config.tariff_version ||
      !config.tariff_source.startsWith("https://")
    )
      throw new Error("invalid_budget");
    this.store.bridgeTransaction(() => {
      const binding = this.store.latestBridgeRecord("machine_budget_binding", "runtime");
      if (binding && binding.id !== config.id)
        throw new Error("budget_rotation_requires_migration");
      if (!binding)
        this.store.appendBridgeRecord("machine_budget_binding", "runtime", { id: config.id });
      const prior = this.store.latestBridgeRecord("machine_budget_config", config.id);
      if (prior && machineDigest(prior) !== machineDigest(config))
        throw new Error("budget_config_conflict");
      if (!prior) this.store.appendBridgeRecord("machine_budget_config", config.id, { ...config });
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
  canStart() {
    return (
      !this.store.latestBridgeRecord("machine_budget_violation", this.config.id) &&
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
      if (this.store.latestBridgeRecord("machine_budget_violation", this.config.id))
        throw new Error("budget_tariff_violation");
      const next = this.status().committed_micro_cny + reserved;
      if (!Number.isSafeInteger(next) || next > this.config.limit_micro_cny)
        throw new Error("budget_exhausted");
      this.store.appendBridgeRecord("machine_budget_call", key, {
        reserved,
        state: "reserved",
        input_hash: request.input_hash,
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
