import { describe, expect, it } from "bun:test";

import { planDeterministicKeywordQuery } from "../../src/query/query-planner.ts";

describe("planDeterministicKeywordQuery", () => {
  it("broadens a natural question into bounded explicit OR terms", () => {
    const planned = planDeterministicKeywordQuery(
      "On 2026-07-09, which review slot did the Aurora workshop choose?",
    );

    expect(planned).toContain('"2026-07-09" OR "review"');
    expect(planned).toContain('"aurora"');
    expect(planned).toContain('"workshop"');
    expect(planned).not.toContain('"which"');
    expect(planned.split(" OR ").length).toBeLessThanOrEqual(16);
  });

  it("preserves a single sentinel term so abstention remains testable", () => {
    expect(planDeterministicKeywordQuery("ZXQPROJECTNOSOURCE91")).toBe("ZXQPROJECTNOSOURCE91");
  });

  it("drops websearch punctuation instead of forwarding operators", () => {
    const planned = planDeterministicKeywordQuery('alpha OR beta -secret "quoted phrase"');

    expect(planned).toBe('"alpha" OR "beta" OR "secret" OR "quoted" OR "phrase"');
  });
});
