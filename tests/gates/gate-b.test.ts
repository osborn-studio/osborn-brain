import { describe, expect, it } from "bun:test";

import { decideGateB, type GateBCheck, gateBExitCode } from "../../src/gates/gate-b.ts";

const passing: GateBCheck = {
  id: "fixture.pass",
  passed: true,
  evidence: "generated fixture",
  detail: "The fixture passed.",
};

describe("Gate B decision", () => {
  it("passes only when every integrated assertion passes", () => {
    const result = decideGateB([passing, { ...passing, id: "fixture.pass.two" }]);
    expect(result).toEqual({ status: "PASS", checks: result.checks, failed_check_ids: [] });
    expect(gateBExitCode(result)).toBe(0);
  });

  it("fails closed for one failure or an empty assertion set", () => {
    const failed = decideGateB([passing, { ...passing, id: "fixture.fail", passed: false }]);
    expect(failed.status).toBe("FAIL");
    expect(failed.failed_check_ids).toEqual(["fixture.fail"]);
    expect(gateBExitCode(failed)).toBe(1);
    expect(decideGateB([])).toMatchObject({
      status: "FAIL",
      failed_check_ids: ["gate.no_checks"],
    });
  });
});
