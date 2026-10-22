import { expect, test } from "bun:test";
import {
  boundVersion,
  type MachineBudgetConfig,
  perArticleBound,
  validBudgetConfig,
} from "../../src/cloud-machine/budget.ts";
import { machineOwners, validateOwners } from "../../src/cloud-machine/owners.ts";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const budget = (over: Partial<MachineBudgetConfig> = {}): MachineBudgetConfig => ({
  id: "deepseek-flash-300cny-v1",
  model: "deepseek-flash",
  limit_micro_cny: 300_000_000,
  input_micro_cny_per_million: 2_000_000,
  output_micro_cny_per_million: 8_000_000,
  input_token_ceiling: 1_000_000,
  tariff_version: "deepseek-official-peak-2026-09-28",
  tariff_source: "https://api-docs.deepseek.com/zh-cn/quick_start/pricing",
  ...over,
});

test("per-article bound and bound version match the Python vector in ops/cloud/test_configure_machine.py", () => {
  expect(perArticleBound(budget())).toBe(4_131_088);
  expect(boundVersion(budget())).toBe("366b3185e9b6b621");
  expect(validBudgetConfig(budget({ per_article_bound_micro_cny: 4_131_088 }))).toBe(true);
  expect(validBudgetConfig(budget({ per_article_bound_micro_cny: 4_131_087 }))).toBe(false);
});

test("a legacy scalar owner is exactly a one-element owner list", () => {
  expect(
    machineOwners({ owner: A, max_jobs: 22, budget: budget(), producer_commit: "a".repeat(40) }),
  ).toEqual([{ user: A, max_jobs: 22, budget: budget() }]);
  expect(machineOwners({ owner: A, max_jobs: 22, producer_commit: "a".repeat(40) })).toEqual([
    { user: A, max_jobs: 22 },
  ]);
});

test("owners reject mixed forms, duplicate users and reused budget ids", () => {
  const commit = "a".repeat(40);
  const owners = [
    { user: A, max_jobs: 22, budget: budget() },
    { user: B, max_jobs: 8, budget: budget({ id: "b" }) },
  ];
  expect(machineOwners({ owners, producer_commit: commit })).toHaveLength(2);
  expect(() => machineOwners({ owners, owner: A, producer_commit: commit })).toThrow(
    "invalid_config",
  );
  expect(() => machineOwners({ owners, max_jobs: 3, producer_commit: commit })).toThrow(
    "invalid_config",
  );
  expect(() => validateOwners([owners[0] as never, owners[0] as never])).toThrow("invalid_config");
  expect(() =>
    validateOwners([owners[0] as never, { user: B, max_jobs: 8, budget: budget() }]),
  ).toThrow("invalid_config");
  expect(() => validateOwners([])).toThrow("invalid_config");
  expect(() => validateOwners([{ user: "x", max_jobs: 1 }])).toThrow("invalid_config");
  expect(() => validateOwners([{ user: A, max_jobs: 2001 }])).toThrow("invalid_config");
});
