import { type MachineBudgetConfig, validBudgetConfig } from "./budget.ts";
import { UUID } from "./transport.ts";

/** One tenant served by this host's PA worker (spec 7.1). */
export interface OwnerConfig {
  user: string;
  max_jobs: number;
  budget?: MachineBudgetConfig;
}
export interface CloudMachineConfig {
  /** Legacy scalar form; converted to a single-element `owners` by migrate-owners. */
  owner?: string;
  max_jobs?: number;
  budget?: MachineBudgetConfig;
  owners?: OwnerConfig[];
  producer_commit: string;
  pending_feedback?: boolean;
  /** Per-user sealing and erasure (spec 7.4); absent on a host that has not migrated yet. */
  sealing?: { etc_dir?: string; backup_dir?: string };
}
/** Hard ceiling of the machine journal (store.latestMachineStates); documented in PA-MACHINE.md. */
export const JOURNAL_CAPACITY = 2001;

/**
 * The effective owner list. A legacy scalar `owner` is exactly a one-element list; both forms are
 * rejected when mixed (the JSON schema enforces the same, this is the runtime check).
 */
export function machineOwners(config: CloudMachineConfig): OwnerConfig[] {
  const legacy = config.owner !== undefined || config.max_jobs !== undefined || "budget" in config;
  if (config.owners !== undefined) {
    if (legacy) throw new Error("invalid_config");
    return validateOwners(config.owners);
  }
  if (config.owner === undefined || config.max_jobs === undefined)
    throw new Error("invalid_config");
  return validateOwners([
    {
      user: config.owner,
      max_jobs: config.max_jobs,
      ...(config.budget ? { budget: config.budget } : {}),
    },
  ]);
}
/** Users and budget ids are unique across owners: a budget id is a ledger identity. */
export function validateOwners(owners: readonly OwnerConfig[]): OwnerConfig[] {
  if (!Array.isArray(owners) || owners.length < 1 || owners.length > 16)
    throw new Error("invalid_config");
  const users = new Set<string>();
  const budgets = new Set<string>();
  for (const owner of owners) {
    if (
      !owner ||
      typeof owner.user !== "string" ||
      !UUID.test(owner.user) ||
      users.has(owner.user) ||
      !Number.isSafeInteger(owner.max_jobs) ||
      owner.max_jobs < 1 ||
      owner.max_jobs > 2000
    )
      throw new Error("invalid_config");
    users.add(owner.user);
    if (owner.budget) {
      // Includes the exactness of a declared per_article_bound_micro_cny.
      if (!validBudgetConfig(owner.budget) || budgets.has(owner.budget.id))
        throw new Error("invalid_config");
      budgets.add(owner.budget.id);
    }
  }
  return owners.map((o) => ({ ...o }));
}
