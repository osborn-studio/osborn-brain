import { describe, expect, it } from "bun:test";

import { decideGateA, type GateACheck, gateAExitCode } from "../../src/gates/gate-a.ts";

const passCheck = {
  id: "fixture.pass",
  passed: true,
  evidence: "fixture",
  detail: "direct evidence passed",
} satisfies GateACheck;

describe("Gate A decision", () => {
  it("returns PASS and exit zero only when every assertion passes", () => {
    const result = decideGateA([passCheck, { ...passCheck, id: "fixture.second" }]);

    expect(result).toEqual({
      status: "PASS",
      checks: [passCheck, { ...passCheck, id: "fixture.second" }],
      failed_check_ids: [],
    });
    expect(gateAExitCode(result)).toBe(0);
  });

  it("returns FAIL and a non-zero exit when one assertion fails", () => {
    const failed = {
      id: "fixture.failed",
      passed: false,
      evidence: "fixture",
      detail: "missing evidence",
    } satisfies GateACheck;
    const result = decideGateA([passCheck, failed]);

    expect(result.status).toBe("FAIL");
    expect(result.failed_check_ids).toEqual(["fixture.failed"]);
    expect(gateAExitCode(result)).toBe(1);
  });

  it("fails closed when no checks are supplied", () => {
    const result = decideGateA([]);

    expect(result.status).toBe("FAIL");
    expect(result.failed_check_ids).toEqual(["gate.no_checks"]);
    expect(gateAExitCode(result)).toBe(1);
  });
});
