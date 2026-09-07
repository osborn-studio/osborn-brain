import { Database } from "bun:sqlite";
import { lstat } from "node:fs/promises";
import path from "node:path";

import type {
  GbrainDoctorCheckState,
  GbrainDoctorResult,
  GbrainDoctorState,
  GbrainRequiredDoctorCheck,
} from "../integrations/gbrain-adapter.ts";
import { GBRAIN_REQUIRED_DOCTOR_CHECKS } from "../integrations/gbrain-adapter.ts";
import { defineCanaryCommand, runCommandWithHardTimeout } from "../integrations/gbrain-canary.ts";

export const DOCTOR_RUNBOOK_PATH =
  "300_Projects/OSBORN_Brain/Operations/OSBORN Brain - Doctor and Freshness Runbook.md" as const;

export type EventLedgerProbeResult =
  | { readonly state: "ok"; readonly offset: number }
  | { readonly state: "disconnected" | "error"; readonly offset: null };

export type DoctorFreshness = "fresh" | "stale" | "disconnected" | "invalid";
export type DoctorIssue =
  | "content_commit_unavailable"
  | "event_ledger_disconnected"
  | "event_ledger_error"
  | "projection_disconnected"
  | "projection_stale"
  | "projection_ahead"
  | "engine_disconnected"
  | "engine_timeout"
  | "engine_error"
  | "engine_required_check_failed";

export interface DoctorReportInput {
  readonly contentCommit: string | null;
  readonly eventLedger: EventLedgerProbeResult;
  readonly engineDoctor: GbrainDoctorResult;
  readonly checkedAt: string;
}

export interface DoctorReport {
  readonly schema_version: 1;
  readonly status: "green" | "red";
  readonly content_commit: string | null;
  readonly event_ledger_state: EventLedgerProbeResult["state"];
  readonly event_offset: number | null;
  readonly projection_offset: number | null;
  readonly lag_events: number | null;
  readonly freshness: DoctorFreshness;
  readonly engine_doctor: {
    readonly state: GbrainDoctorState;
    readonly required_checks: Readonly<Record<GbrainRequiredDoctorCheck, GbrainDoctorCheckState>>;
    readonly warning_count: number;
    readonly duration_ms: number | null;
    readonly detail_code: string | null;
  };
  readonly checked_at: string;
  readonly runbook_path: typeof DOCTOR_RUNBOOK_PATH;
  readonly issues: readonly DoctorIssue[];
}

export type DoctorValidationErrorCode = "invalid_checked_at" | "invalid_runtime_path";

export class DoctorValidationError extends Error {
  constructor(
    readonly code: DoctorValidationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DoctorValidationError";
  }
}

const commitPattern = /^[0-9a-f]{40}$/;
const detailCodePattern = /^[a-z][a-z0-9_]{0,63}$/;
const utcTimestampPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;

export function collectDoctorReport(input: DoctorReportInput): DoctorReport {
  const checkedAt = normalizeUtcTimestamp(input.checkedAt);
  const issues: DoctorIssue[] = [];
  const contentCommit =
    typeof input.contentCommit === "string" && commitPattern.test(input.contentCommit)
      ? input.contentCommit
      : null;
  if (!contentCommit) issues.push("content_commit_unavailable");

  const eventLedger = sanitizeEventLedger(input.eventLedger);
  if (eventLedger.state === "disconnected") issues.push("event_ledger_disconnected");
  if (eventLedger.state === "error") issues.push("event_ledger_error");

  const engine = sanitizeEngineDoctor(input.engineDoctor);
  const projectionOffset = engine.projection_offset;
  let freshness: DoctorFreshness = "disconnected";
  let lagEvents: number | null = null;
  if (eventLedger.offset === null || projectionOffset === null) {
    issues.push("projection_disconnected");
  } else if (projectionOffset < eventLedger.offset) {
    freshness = "stale";
    lagEvents = eventLedger.offset - projectionOffset;
    issues.push("projection_stale");
  } else if (projectionOffset > eventLedger.offset) {
    freshness = "invalid";
    issues.push("projection_ahead");
  } else {
    freshness = "fresh";
    lagEvents = 0;
  }

  if (engine.state === "disconnected") issues.push("engine_disconnected");
  else if (engine.state === "timeout") issues.push("engine_timeout");
  else if (engine.state === "error") issues.push("engine_error");
  if (
    engine.state !== "disconnected" &&
    GBRAIN_REQUIRED_DOCTOR_CHECKS.some((check) => engine.required_checks[check] !== "ok")
  ) {
    issues.push("engine_required_check_failed");
  }

  return {
    schema_version: 1,
    status: issues.length === 0 ? "green" : "red",
    content_commit: contentCommit,
    event_ledger_state: eventLedger.state,
    event_offset: eventLedger.offset,
    projection_offset: projectionOffset,
    lag_events: lagEvents,
    freshness,
    engine_doctor: {
      state: engine.state,
      required_checks: engine.required_checks,
      warning_count: engine.warning_count,
      duration_ms: engine.duration_ms,
      detail_code: engine.detail_code,
    },
    checked_at: checkedAt,
    runbook_path: DOCTOR_RUNBOOK_PATH,
    issues,
  };
}

export function renderDoctorJson(report: DoctorReport): string {
  return JSON.stringify(report);
}

export function renderDoctorHuman(report: DoctorReport): string {
  const issueText = report.issues.length === 0 ? "none" : report.issues.join(", ");
  return [
    `OSBORN Brain doctor: ${report.status.toUpperCase()}`,
    `Content commit: ${report.content_commit ?? "unavailable"}`,
    `Event offset: ${report.event_offset ?? "disconnected"}`,
    `Projection offset: ${report.projection_offset ?? "disconnected"}`,
    `Freshness: ${report.freshness}`,
    `Engine doctor: ${report.engine_doctor.state}`,
    `Issues: ${issueText}`,
    `Runbook: ${report.runbook_path}`,
  ].join("\n");
}

export async function probeRuntimeEventLedger(
  runtimeDirectory: string,
): Promise<EventLedgerProbeResult> {
  if (
    !path.isAbsolute(runtimeDirectory) ||
    path.parse(runtimeDirectory).root === runtimeDirectory
  ) {
    throw new DoctorValidationError(
      "invalid_runtime_path",
      "Doctor runtime path must be an absolute non-root directory.",
    );
  }
  try {
    const runtimeStatus = await safeLstat(runtimeDirectory);
    if (!runtimeStatus) return { state: "disconnected", offset: null };
    if (!runtimeStatus.isDirectory() || runtimeStatus.isSymbolicLink()) {
      return { state: "error", offset: null };
    }
    const ledgerPath = path.join(runtimeDirectory, "ledger.sqlite");
    const ledgerStatus = await safeLstat(ledgerPath);
    if (!ledgerStatus) return { state: "disconnected", offset: null };
    if (!ledgerStatus.isFile() || ledgerStatus.isSymbolicLink()) {
      return { state: "error", offset: null };
    }
    const database = new Database(ledgerPath, { readonly: true, strict: true });
    try {
      const row = database
        .query<{ event_count: number; last_offset: number }, []>(
          "SELECT COUNT(*) AS event_count, COALESCE(MAX(offset), 0) AS last_offset FROM events",
        )
        .get();
      if (
        !row ||
        !Number.isSafeInteger(row.event_count) ||
        row.event_count < 0 ||
        !Number.isSafeInteger(row.last_offset) ||
        row.last_offset < 0 ||
        row.event_count !== row.last_offset
      ) {
        return { state: "error", offset: null };
      }
      return { state: "ok", offset: row.last_offset };
    } finally {
      database.close(false);
    }
  } catch {
    return { state: "error", offset: null };
  }
}

export async function probeGitContentCommit(projectRoot: string): Promise<string | null> {
  if (!path.isAbsolute(projectRoot) || path.parse(projectRoot).root === projectRoot) return null;
  try {
    const command = await runCommandWithHardTimeout(
      defineCanaryCommand({
        name: "doctor_content_commit",
        executable: "git",
        args: ["rev-parse", "HEAD"],
        cwd: projectRoot,
        timeoutMs: 5_000,
        maxOutputBytes: 1_024,
      }),
    );
    const commit = command.stdout.trim();
    return command.exitCode === 0 && !command.timedOut && commitPattern.test(commit)
      ? commit
      : null;
  } catch {
    return null;
  }
}

function sanitizeEventLedger(input: EventLedgerProbeResult): EventLedgerProbeResult {
  if (input?.state === "ok" && Number.isSafeInteger(input.offset) && input.offset >= 0) {
    return { state: "ok", offset: input.offset };
  }
  if (input?.state === "disconnected") return { state: "disconnected", offset: null };
  return { state: "error", offset: null };
}

function sanitizeEngineDoctor(input: GbrainDoctorResult): GbrainDoctorResult {
  const state: GbrainDoctorState = ["ok", "disconnected", "error", "timeout"].includes(input?.state)
    ? input.state
    : "error";
  const projectionOffset =
    Number.isSafeInteger(input?.projection_offset) && (input.projection_offset ?? -1) >= 0
      ? input.projection_offset
      : null;
  const requiredChecks = Object.fromEntries(
    GBRAIN_REQUIRED_DOCTOR_CHECKS.map((check) => {
      const candidate = input?.required_checks?.[check];
      return [
        check,
        candidate === "ok" || candidate === "warn" || candidate === "fail" ? candidate : "missing",
      ];
    }),
  ) as Record<GbrainRequiredDoctorCheck, GbrainDoctorCheckState>;
  const warningCount =
    Number.isSafeInteger(input?.warning_count) &&
    input.warning_count >= 0 &&
    input.warning_count <= 10_000
      ? input.warning_count
      : 0;
  const durationMs =
    Number.isSafeInteger(input?.duration_ms) &&
    (input.duration_ms ?? -1) >= 0 &&
    (input.duration_ms ?? Number.POSITIVE_INFINITY) <= 3_600_000
      ? input.duration_ms
      : null;
  const detailCode =
    input?.detail_code === null
      ? null
      : typeof input?.detail_code === "string" && detailCodePattern.test(input.detail_code)
        ? input.detail_code
        : "engine_doctor_error";
  return {
    state,
    projection_offset: projectionOffset,
    required_checks: requiredChecks,
    warning_count: warningCount,
    duration_ms: durationMs,
    detail_code: detailCode,
  };
}

function normalizeUtcTimestamp(value: string): string {
  const match = typeof value === "string" ? utcTimestampPattern.exec(value) : null;
  if (!match) {
    throw new DoctorValidationError("invalid_checked_at", "Doctor checked_at is invalid.");
  }
  const parsed = new Date(value);
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.getUTCFullYear() !== Number(match[1]) ||
    parsed.getUTCMonth() + 1 !== Number(match[2]) ||
    parsed.getUTCDate() !== Number(match[3]) ||
    parsed.getUTCHours() !== Number(match[4]) ||
    parsed.getUTCMinutes() !== Number(match[5]) ||
    parsed.getUTCSeconds() !== Number(match[6])
  ) {
    throw new DoctorValidationError("invalid_checked_at", "Doctor checked_at is invalid.");
  }
  return parsed.toISOString();
}

async function safeLstat(target: string) {
  try {
    return await lstat(target);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") return null;
    throw error;
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
