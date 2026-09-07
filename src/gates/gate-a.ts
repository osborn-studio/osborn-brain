export interface GateACheck {
  readonly id: string;
  readonly passed: boolean;
  readonly evidence: string;
  readonly detail: string;
}

export interface GateAResult {
  readonly status: "FAIL" | "PASS";
  readonly checks: readonly GateACheck[];
  readonly failed_check_ids: readonly string[];
}

export function decideGateA(checks: readonly GateACheck[]): GateAResult {
  if (checks.length === 0) {
    return { status: "FAIL", checks, failed_check_ids: ["gate.no_checks"] };
  }

  const failedCheckIds = checks.filter((check) => !check.passed).map((check) => check.id);
  return {
    status: failedCheckIds.length === 0 ? "PASS" : "FAIL",
    checks,
    failed_check_ids: failedCheckIds,
  };
}

export function gateAExitCode(result: GateAResult): 0 | 1 {
  return result.status === "PASS" ? 0 : 1;
}
