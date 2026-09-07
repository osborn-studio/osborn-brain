import { describe, expect, it } from "bun:test";

import Ajv from "ajv";

import doctorReportSchema from "../../config/doctor-report.schema.json" with { type: "json" };
import {
  collectDoctorReport,
  DOCTOR_RUNBOOK_PATH,
  renderDoctorHuman,
  renderDoctorJson,
} from "../../src/health/doctor-service.ts";
import {
  GBRAIN_REQUIRED_DOCTOR_CHECKS,
  type GbrainDoctorResult,
} from "../../src/integrations/gbrain-adapter.ts";

const validateDoctorReport = new Ajv({ allErrors: true, strict: true }).compile(doctorReportSchema);

function engine(overrides: Partial<GbrainDoctorResult> = {}): GbrainDoctorResult {
  return {
    state: "ok",
    projection_offset: 42,
    required_checks: Object.fromEntries(
      GBRAIN_REQUIRED_DOCTOR_CHECKS.map((check) => [check, "ok"]),
    ) as GbrainDoctorResult["required_checks"],
    warning_count: 9,
    duration_ms: 50,
    detail_code: null,
    ...overrides,
  };
}

describe("OSBORN doctor report", () => {
  it("reports green only when content, ledger, projection, and required engine checks agree", () => {
    const report = collectDoctorReport({
      contentCommit: "a".repeat(40),
      eventLedger: { state: "ok", offset: 42 },
      engineDoctor: engine(),
      checkedAt: "2026-07-18T20:00:00.000Z",
    });

    expect(report).toMatchObject({
      status: "green",
      event_offset: 42,
      projection_offset: 42,
      lag_events: 0,
      freshness: "fresh",
      issues: [],
      runbook_path: DOCTOR_RUNBOOK_PATH,
    });
    expect(report.engine_doctor.warning_count).toBe(9);
    expect(validateDoctorReport(report)).toBe(true);
    expect(renderDoctorHuman(report)).toContain("OSBORN Brain doctor: GREEN");
    expect(JSON.parse(renderDoctorJson(report))).toEqual(report);
  });

  it("never reports green for stale, ahead, or disconnected projections", () => {
    const stale = collectDoctorReport({
      contentCommit: "b".repeat(40),
      eventLedger: { state: "ok", offset: 45 },
      engineDoctor: engine(),
      checkedAt: "2026-07-18T20:00:00.000Z",
    });
    const ahead = collectDoctorReport({
      contentCommit: "b".repeat(40),
      eventLedger: { state: "ok", offset: 41 },
      engineDoctor: engine(),
      checkedAt: "2026-07-18T20:00:00.000Z",
    });
    const disconnected = collectDoctorReport({
      contentCommit: "b".repeat(40),
      eventLedger: { state: "disconnected", offset: null },
      engineDoctor: engine({ state: "disconnected", projection_offset: null }),
      checkedAt: "2026-07-18T20:00:00.000Z",
    });

    expect(stale).toMatchObject({
      status: "red",
      freshness: "stale",
      lag_events: 3,
      issues: ["projection_stale"],
    });
    expect(ahead).toMatchObject({
      status: "red",
      freshness: "invalid",
      lag_events: null,
      issues: ["projection_ahead"],
    });
    expect(disconnected.status).toBe("red");
    expect(disconnected.issues).toContain("event_ledger_disconnected");
    expect(disconnected.issues).toContain("projection_disconnected");
    expect(disconnected.issues).toContain("engine_disconnected");
  });

  it("fails closed and redacts invalid engine detail instead of printing secret-like input", () => {
    const secretLikeDetail = ["s", "k-123456789012345678901234567890"].join("");
    const report = collectDoctorReport({
      contentCommit: "not-a-commit",
      eventLedger: { state: "error", offset: null },
      engineDoctor: engine({
        state: "error",
        projection_offset: null,
        detail_code: secretLikeDetail,
        required_checks: {
          ...engine().required_checks,
          connection: "fail",
        },
      }),
      checkedAt: "2026-07-18T20:00:00.000Z",
    });
    const serialized = `${renderDoctorJson(report)}\n${renderDoctorHuman(report)}`;

    expect(report.status).toBe("red");
    expect(report.content_commit).toBeNull();
    expect(report.engine_doctor.detail_code).toBe("engine_doctor_error");
    expect(serialized).not.toContain(secretLikeDetail);
    expect(serialized).toContain(DOCTOR_RUNBOOK_PATH);
    expect(validateDoctorReport(report)).toBe(true);
  });
});
