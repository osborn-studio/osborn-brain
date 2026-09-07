import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import Ajv from "ajv";

import gateBReportSchema from "../config/gate-b-report.schema.json" with { type: "json" };
import { decideGateB, type GateBCheck, gateBExitCode } from "../src/gates/gate-b.ts";
import { type GateBObservation, runGateB } from "../src/gates/gate-b-runner.ts";
import { probeGitContentCommit } from "../src/health/doctor-service.ts";
import { GBRAIN_REQUIRED_DOCTOR_CHECKS } from "../src/integrations/gbrain-adapter.ts";
import {
  defineCanaryCommand,
  runCommandWithHardTimeout,
} from "../src/integrations/gbrain-canary.ts";
import { resolveFrozenGbrainUpstreamPath } from "../src/integrations/gbrain-upstream.ts";

const projectRoot = path.resolve(import.meta.dir, "..");
const temporaryBase = path.join(projectRoot, "runtime/gate-b-tmp");
const upstreamPath = resolveFrozenGbrainUpstreamPath({
  projectRoot,
  ...(Bun.env.OSBORN_GBRAIN_UPSTREAM === undefined
    ? {}
    : { override: Bun.env.OSBORN_GBRAIN_UPSTREAM }),
});
const paPath = Bun.env.OSBORN_PROTECTED_PA_PATH ?? "/Volumes/AIMATE_WORK/Developer/CodeX/Osborn-PA";
const validateReport = new Ajv({ allErrors: true, strict: true }).compile(gateBReportSchema);

async function main(): Promise<void> {
  await mkdir(temporaryBase, { recursive: true, mode: 0o700 });
  const runtime = await mkdtemp(path.join(temporaryBase, "run-"));
  let observation: GateBObservation;
  try {
    const contentCommit = await probeGitContentCommit(projectRoot);
    if (!contentCommit) throw new Error("content commit unavailable");
    observation = await runGateB({
      projectRoot,
      runtimeDirectory: runtime,
      upstreamPath,
      contentCommit,
    });
  } catch {
    await rm(runtime, { recursive: true, force: true });
    console.error(JSON.stringify({ status: "FAIL", error: "gate_b_execution_failed" }));
    process.exitCode = 1;
    return;
  }

  await rm(runtime, { recursive: true, force: true });
  const runtimeCleaned = !(await pathExists(runtime));
  const [repositoryVerified, gateARevalidated, paClean] = await Promise.all([
    runRepositoryVerify(),
    runGateARevalidation(),
    checkPaClean(),
  ]);
  const checks = buildChecks(
    observation,
    runtimeCleaned,
    repositoryVerified,
    gateARevalidated,
    paClean,
  );
  const decision = decideGateB(checks);
  const requiredChecksOk = GBRAIN_REQUIRED_DOCTOR_CHECKS.filter(
    (check) => observation.doctor.engine_doctor.required_checks[check] === "ok",
  ).length;
  const report = {
    schema_version: "osborn-gate-b-v1",
    gate_scope: "p0_engineering",
    status: decision.status,
    content_commit: observation.content_commit,
    runtime_started_empty: observation.runtime_started_empty,
    runtime_cleaned: runtimeCleaned,
    metrics: {
      capture: observation.capture,
      corpus: observation.corpus,
      smoke: observation.smoke,
      local_queries: observation.local_queries,
      today_feedback: observation.today_feedback,
      recovery: observation.recovery,
      doctor: {
        status: observation.doctor.status,
        event_offset: observation.doctor.event_offset,
        projection_offset: observation.doctor.projection_offset,
        freshness: observation.doctor.freshness,
        required_checks_ok: requiredChecksOk,
        issue_count: observation.doctor.issues.length,
      },
    },
    operating_evidence: {
      status: "pending_real_elapsed_time",
      active_day_canary_observed: 1,
      active_day_canary_required: 5,
      maintenance_days_observed: 0,
      maintenance_days_required: 10,
    },
    checks: decision.checks,
    failed_check_ids: decision.failed_check_ids,
  } as const;
  if (!validateReport(report)) {
    console.error(JSON.stringify({ status: "FAIL", error: "gate_b_report_invalid" }));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = gateBExitCode(decision);
}

function buildChecks(
  observation: GateBObservation,
  runtimeCleaned: boolean,
  repositoryVerified: boolean,
  gateARevalidated: boolean,
  paClean: boolean,
): GateBCheck[] {
  const checks: GateBCheck[] = [];
  add(
    checks,
    "runtime.empty_cleanup",
    observation.runtime_started_empty && runtimeCleaned,
    "fresh project-volume runtime",
    "Gate B began with an empty runtime and removed it after the run.",
  );
  add(
    checks,
    "capture.vertical_slice",
    observation.capture.status === "captured" &&
      observation.capture.event_offset === 2 &&
      observation.capture.query_state === "supported" &&
      observation.capture.citation_count >= 1 &&
      observation.capture.latency_ms <= 15_000,
    "real capture → ledger → Markdown → frozen PGLite → Query API",
    "A fresh one-step synthetic capture was citation-supported within 15 seconds.",
  );
  add(
    checks,
    "corpus.ledger_projection",
    observation.corpus.fixture_count === 40 &&
      Object.values(observation.corpus.scenario_counts).every((count) => count === 10) &&
      observation.corpus.initial_event_offset === 56 &&
      observation.corpus.registry_checksum_match &&
      observation.corpus.materialization_match &&
      observation.corpus.rename_identity_stable,
    "40 generated fixtures through SQLite ledger/Registry/materializer",
    "All scenarios, lifecycle offsets, checksums, bytes, and rename identities match.",
  );
  add(
    checks,
    "smoke.thresholds",
    observation.smoke.question_count === 20 &&
      observation.smoke.mode_run_count === 40 &&
      observation.smoke.passed === 40 &&
      observation.smoke.failed === 0 &&
      observation.smoke.routing_recall_at_k >= 0.9 &&
      observation.smoke.citation_file_support_rate >= 0.95 &&
      observation.smoke.citation_openable_rate === 1,
    "fixed P0 question set on empty frozen PGLite projection",
    "Recall, citation support, and citation openability meet their declared thresholds.",
  );
  add(
    checks,
    "queries.ten_real_local",
    observation.local_queries.count === 10 &&
      observation.local_queries.citation_or_abstain_count === 10 &&
      observation.local_queries.citation_or_abstain_rate === 1,
    "ten preselected full-mode real local queries across four scenarios",
    "Every selected query returned a canonical citation or the declared abstention.",
  );
  add(
    checks,
    "today.feedback_undo",
    observation.today_feedback.today_state === "candidate" &&
      observation.today_feedback.card_id !== null &&
      observation.today_feedback.feedback_state === "opened" &&
      observation.today_feedback.feedback_event_count === 4 &&
      observation.today_feedback.undo_event_count === 1 &&
      observation.today_feedback.history_retained &&
      observation.today_feedback.markdown_unchanged &&
      observation.today_feedback.post_feedback_event_offset === 60,
    "deterministic Today plus four append-only feedback events",
    "Undo restored opened state, retained history, and changed no Markdown bytes.",
  );
  add(
    checks,
    "recovery.empty_rebuild_delete",
    observation.recovery.exported_event_count === 61 &&
      observation.recovery.recovered_event_offset === 61 &&
      observation.recovery.registry_checksum_match &&
      observation.recovery.feedback_state_match &&
      observation.recovery.deleted_query_hits === 0 &&
      observation.recovery.survivor_query_hits > 0 &&
      !observation.recovery.deleted_marker_in_markdown &&
      observation.recovery.rebuilt_from_empty,
    "checksum JSONL → empty ledger/Registry/Markdown/PGLite recovery",
    "Deleted evidence stayed absent after full rebuild while a survivor remained retrievable.",
  );
  add(
    checks,
    "doctor.fresh_green",
    observation.doctor.status === "green" &&
      observation.doctor.event_offset === 61 &&
      observation.doctor.projection_offset === 61 &&
      observation.doctor.freshness === "fresh" &&
      observation.doctor.issues.length === 0 &&
      GBRAIN_REQUIRED_DOCTOR_CHECKS.every(
        (check) => observation.doctor.engine_doctor.required_checks[check] === "ok",
      ),
    "B-11 doctor on recovered runtime",
    "Ledger and projection offsets match and all eight required engine checks are green.",
  );
  add(
    checks,
    "repository.verify",
    repositoryVerified,
    "fresh bun run verify after integration and cleanup",
    "Lint, TypeScript, unit/integration tests, docs, and Schemas pass.",
  );
  add(
    checks,
    "gate_a.revalidated",
    gateARevalidated,
    "fresh Gate A machine revalidation after Gate B workload",
    "Frozen upstream and protected source/global hashes remain valid.",
  );
  add(
    checks,
    "pa.read_only",
    paClean,
    "fresh git status of protected PA repository",
    "The production-adjacent PA repository remains clean and unmodified.",
  );
  return checks;
}

function add(
  checks: GateBCheck[],
  id: string,
  passed: boolean,
  evidence: string,
  detail: string,
): void {
  checks.push({ id, passed, evidence, detail });
}

async function runRepositoryVerify(): Promise<boolean> {
  const bun = Bun.which("bun");
  if (!bun) return false;
  const temporary = path.join(projectRoot, "runtime/test-tmp");
  await mkdir(temporary, { recursive: true, mode: 0o700 });
  const result = await runCommandWithHardTimeout(
    defineCanaryCommand({
      name: "gate_b_repository_verify",
      executable: bun,
      args: ["run", "verify"],
      cwd: projectRoot,
      env: safeEnvironment({ TEST_TMPDIR: temporary, TMPDIR: temporary }),
      timeoutMs: 300_000,
      maxOutputBytes: 4_096,
    }),
  );
  return result.exitCode === 0 && !result.timedOut;
}

async function runGateARevalidation(): Promise<boolean> {
  const bun = Bun.which("bun");
  if (!bun) return false;
  const result = await runCommandWithHardTimeout(
    defineCanaryCommand({
      name: "gate_b_gate_a_revalidation",
      executable: bun,
      args: ["run", "scripts/gate-a.ts", "--json"],
      cwd: projectRoot,
      env: safeEnvironment(),
      timeoutMs: 30_000,
      maxOutputBytes: 16_384,
    }),
  );
  if (result.exitCode !== 0 || result.timedOut) return false;
  try {
    const value = JSON.parse(result.stdout) as { readonly status?: string };
    return value.status === "PASS";
  } catch {
    return false;
  }
}

async function checkPaClean(): Promise<boolean> {
  const result = await runCommandWithHardTimeout(
    defineCanaryCommand({
      name: "gate_b_pa_status",
      executable: "git",
      args: ["status", "--porcelain=v1"],
      cwd: paPath,
      env: safeEnvironment(),
      timeoutMs: 10_000,
      maxOutputBytes: 1_024,
    }),
  );
  return result.exitCode === 0 && !result.timedOut && result.stdout.trim() === "";
}

function safeEnvironment(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const environment: Record<string, string | undefined> = {};
  for (const key of ["LANG", "LC_ALL", "PATH", "SHELL", "TEMP", "TMP", "USER"]) {
    environment[key] = Bun.env[key];
  }
  return { ...environment, ...extra, NO_COLOR: "1" };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

await main();
