import { homedir } from "node:os";
import path from "node:path";

import { decideGateA, type GateACheck, gateAExitCode } from "../src/gates/gate-a.ts";
import { resolveFrozenGbrainUpstreamPath } from "../src/integrations/gbrain-upstream.ts";

interface CanaryStep {
  readonly timeout_ms?: number;
  readonly timed_out?: boolean;
  readonly passed?: boolean;
}

interface CanaryEvidence {
  readonly status?: string;
  readonly engine?: string;
  readonly upstream?: { readonly commit?: string; readonly version?: string };
  readonly isolation?: { readonly cleanup?: string };
  readonly assertions?: Record<string, unknown>;
  readonly doctor?: {
    readonly exit_code?: number;
    readonly core_checks?: Record<string, unknown>;
  };
  readonly gaps?: readonly string[];
  readonly steps?: readonly CanaryStep[];
}

interface VersionManifestEvidence {
  readonly gbrain?: {
    readonly commit?: string;
    readonly dirty?: boolean;
    readonly source?: string;
    readonly version?: string;
  };
  readonly storage?: { readonly engine?: string; readonly imageDigest?: string };
}

const root = path.resolve(import.meta.dir, "..");
const frozenCommit = "f72de97943eb9dc1292a80f85d19db7e311855dc";
const frozenVersion = "0.42.62.0";
const expectedConfigHash = "4881491385d879b2b4b453eb84973c34af56a383e8c240109981f172b09be0ec";
const expectedForkDiffHash = "dd7d1363c3ade303d8b2447f009ff0a7fcea54dd14f7c4ca9e708a7b0fab753d";
const expectedAttachmentHash = "d40a3baabd8889f792414f6116417ef87ca568516bd5025d4fa97ee94ff62c01";
const expectedPostgresDigest =
  "sha256:1d533553fefe4f12e5d80c7b80622ba0c382abb5758856f52983d8789179f0fb";

const artifactPaths = [
  "000_System/Benchmarks/runs/2026-07-18-A-01-gbrain-upstream-freeze.md",
  "000_System/Benchmarks/runs/2026-07-18-A-02-pglite-lifecycle-canary.md",
  "000_System/Benchmarks/runs/2026-07-18-A-02-pglite-lifecycle-canary.json",
  "000_System/Benchmarks/runs/2026-07-18-A-03-docker-postgres-lifecycle-canary.md",
  "000_System/Benchmarks/runs/2026-07-18-A-03-docker-postgres-lifecycle-canary.json",
  "000_System/Benchmarks/runs/2026-07-18-A-04-gbrain-capability-matrix.md",
  "300_Projects/OSBORN_Brain/Implementation/OSBORN Brain - Canonical Identity Lifecycle Contract.md",
  "300_Projects/OSBORN_Brain/Implementation/ADR-002 - Event Ledger and Deterministic Export.md",
  "300_Projects/OSBORN_Brain/Implementation/OSBORN Brain - Threat Model and Provider Policy.md",
] as const;

async function main(): Promise<void> {
  const checks: GateACheck[] = [];
  const pglite = await readJson<CanaryEvidence>(
    "000_System/Benchmarks/runs/2026-07-18-A-02-pglite-lifecycle-canary.json",
  );
  const postgres = await readJson<CanaryEvidence>(
    "000_System/Benchmarks/runs/2026-07-18-A-03-docker-postgres-lifecycle-canary.json",
  );
  const manifest = await readJson<VersionManifestEvidence>("config/version-manifest.json");
  const masterPlan = await Bun.file(
    path.join(
      root,
      "300_Projects/OSBORN_Brain/Implementation/OSBORN Brain - Master Implementation Plan.md",
    ),
  ).text();
  const capabilityMatrix = await Bun.file(
    path.join(root, "000_System/Benchmarks/runs/2026-07-18-A-04-gbrain-capability-matrix.md"),
  ).text();

  addCheck(
    checks,
    "artifacts.complete",
    (
      await Promise.all(
        artifactPaths.map((relativePath) => Bun.file(path.join(root, relativePath)).exists()),
      )
    ).every(Boolean),
    "A-01 through A-07 evidence artifacts",
    "All required Gate A input artifacts exist.",
  );
  addCheck(
    checks,
    "canary.pglite",
    canaryBasePassed(pglite, "pglite", 26),
    "A-02 machine evidence",
    "PGLite canary is pass_with_gaps; all 26 steps passed with hard timeouts and cleanup.",
  );
  addCheck(
    checks,
    "canary.postgres",
    canaryBasePassed(postgres, "postgres", 35),
    "A-03 machine evidence",
    "Docker Postgres canary is pass_with_gaps; all 35 steps passed with hard timeouts and cleanup.",
  );
  addCheck(
    checks,
    "gbrain.doctor",
    doctorPassed(pglite) && doctorPassed(postgres),
    "A-02/A-03 doctor.core_checks",
    "Both engines exited doctor 0 and all recorded core checks are ok.",
  );
  addCheck(
    checks,
    "gbrain.query_timeout",
    assertion(pglite, "query_exited_without_timeout") &&
      assertion(postgres, "query_exited_without_timeout"),
    "A-02/A-03 assertions.query_exited_without_timeout",
    "Search/query exited under hard timeout on both engines.",
  );
  addCheck(
    checks,
    "projection.delete_hidden",
    assertion(pglite, "deleted_page_hidden_before_rebuild") &&
      assertion(postgres, "deleted_page_hidden_before_rebuild"),
    "A-02/A-03 assertions.deleted_page_hidden_before_rebuild",
    "A deleted projection page was not retrievable before rebuild on either engine.",
  );
  addCheck(
    checks,
    "projection.rebuild",
    assertion(pglite, "deleted_source_page_returns_after_rebuild") &&
      assertion(postgres, "deleted_source_page_returns_after_rebuild") &&
      hasKnownProjectionGaps(pglite) &&
      hasKnownProjectionGaps(postgres) &&
      capabilityMatrix.includes("OSBORN tombstones and deletion propagation remain authoritative"),
    "A-02/A-03 rebuild assertions and A-04 required-gap boundary",
    "Empty projections rebuild from Markdown; DB-only delete/timeline loss is explicitly routed to ledger/materializer controls.",
  );
  addCheck(
    checks,
    "contracts.identity_event_security",
    masterPlan.includes("**Evidence:** [[OSBORN Brain - Canonical Identity Lifecycle Contract]]") &&
      masterPlan.includes("**Evidence:** [[ADR-002 - Event Ledger and Deterministic Export]]") &&
      masterPlan.includes("**Evidence:** [[OSBORN Brain - Threat Model and Provider Policy]]"),
    "A-05/A-06/A-07 executable contracts; bun run verify",
    "Identity, event/export, and provider-security contracts are registered in the master plan.",
  );
  addCheck(
    checks,
    "adr.states",
    ["ADR-001", "ADR-002", "ADR-003", "ADR-004", "ADR-005"].every((adr) =>
      new RegExp(`\\| ${adr} \\|[^\\n]+\\| accepted at A-`).test(masterPlan),
    ),
    "Master plan ADR table",
    "ADR-001 through ADR-005 have explicit accepted states.",
  );
  addCheck(
    checks,
    "manifest.pin",
    manifest.gbrain?.commit === frozenCommit &&
      manifest.gbrain.version === frozenVersion &&
      manifest.gbrain.source === "official-upstream" &&
      manifest.gbrain.dirty === false &&
      manifest.storage?.engine === "pglite" &&
      manifest.storage.imageDigest === expectedPostgresDigest,
    "config/version-manifest.json",
    "Manifest pins official gbrain, PGLite, and the Docker Postgres fallback digest.",
  );

  const upstreamPath = resolveFrozenGbrainUpstreamPath({
    projectRoot: root,
    ...(process.env.OSBORN_FROZEN_GBRAIN_PATH === undefined
      ? {}
      : { override: process.env.OSBORN_FROZEN_GBRAIN_PATH }),
  });
  const upstreamHead = runGit(upstreamPath, ["rev-parse", "HEAD"]);
  const upstreamStatus = runGit(upstreamPath, ["status", "--porcelain=v1"]);
  const upstreamVersion = await readTextIfPresent(path.join(upstreamPath, "VERSION"));
  addCheck(
    checks,
    "upstream.frozen_clean",
    upstreamHead === frozenCommit && upstreamStatus === "" && upstreamVersion === frozenVersion,
    "Fresh read-only check of frozen upstream clone",
    "The frozen official clone is still clean at the recorded commit/version.",
  );

  const globalConfigPath =
    process.env.OSBORN_PROTECTED_GBRAIN_CONFIG ?? path.join(homedir(), ".gbrain/config.json");
  addCheck(
    checks,
    "global.config_unchanged",
    (await hashFileIfPresent(globalConfigPath)) === expectedConfigHash,
    "SHA-256 only; global config contents not inspected",
    "Protected global gbrain config hash remains unchanged.",
  );

  const dirtyForkPath =
    process.env.OSBORN_PROTECTED_GBRAIN_FORK ??
    path.join(homedir(), "Developer/ClaudeCode/01_active/osborn-gbrain");
  const forkStatus = runGit(dirtyForkPath, ["status", "--short"]);
  const forkDiff = runGitBytes(dirtyForkPath, ["diff", "--binary"]);
  addCheck(
    checks,
    "global.dirty_fork_unchanged",
    forkStatus === "M src/cli.ts" && forkDiff !== null && sha256(forkDiff) === expectedForkDiffHash,
    "Fresh status plus binary-diff SHA-256",
    "Protected dirty fork still has only its original user change.",
  );

  const attachmentPath =
    process.env.OSBORN_SOURCE_ATTACHMENT ??
    path.join(homedir(), ".codex/attachments/2016ee92-831f-46ec-9b51-c78d3a889456/pasted-text.txt");
  addCheck(
    checks,
    "source.attachment_unchanged",
    (await hashFileIfPresent(attachmentPath)) === expectedAttachmentHash,
    "SHA-256 of original user attachment",
    "The v1.0 source attachment remains byte-for-byte unchanged.",
  );

  const result = decideGateA(checks);
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const check of result.checks) {
      console.log(`${check.passed ? "PASS" : "FAIL"} ${check.id}: ${check.detail}`);
    }
    console.log(`Gate A: ${result.status}`);
    if (result.failed_check_ids.length > 0) {
      console.error(`Failed checks: ${result.failed_check_ids.join(", ")}`);
    }
  }
  process.exitCode = gateAExitCode(result);
}

function addCheck(
  checks: GateACheck[],
  id: string,
  passed: boolean,
  evidence: string,
  detail: string,
): void {
  checks.push({ id, passed, evidence, detail });
}

function canaryBasePassed(evidence: CanaryEvidence, engine: string, stepCount: number): boolean {
  return (
    evidence.status === "pass_with_gaps" &&
    evidence.engine === engine &&
    evidence.upstream?.commit === frozenCommit &&
    evidence.upstream.version === frozenVersion &&
    evidence.isolation?.cleanup === "verified" &&
    evidence.steps?.length === stepCount &&
    evidence.steps.every(
      (step) =>
        step.passed === true &&
        step.timed_out === false &&
        typeof step.timeout_ms === "number" &&
        step.timeout_ms > 0,
    ) === true
  );
}

function doctorPassed(evidence: CanaryEvidence): boolean {
  const checks = Object.values(evidence.doctor?.core_checks ?? {});
  return (
    evidence.doctor?.exit_code === 0 &&
    checks.length >= 8 &&
    checks.every((value) => value === "ok")
  );
}

function assertion(evidence: CanaryEvidence, key: string): boolean {
  return evidence.assertions?.[key] === true;
}

function hasKnownProjectionGaps(evidence: CanaryEvidence): boolean {
  const joined = (evidence.gaps ?? []).join("\n");
  return (
    joined.includes("No native page rename") &&
    joined.includes("DB-only soft delete") &&
    joined.includes("DB-only timeline event")
  );
}

async function readJson<T>(relativePath: string): Promise<T> {
  return (await Bun.file(path.join(root, relativePath)).json()) as T;
}

async function readTextIfPresent(filePath: string): Promise<string | null> {
  const file = Bun.file(filePath);
  return (await file.exists()) ? (await file.text()).trim() : null;
}

async function hashFileIfPresent(filePath: string): Promise<string | null> {
  const file = Bun.file(filePath);
  return (await file.exists()) ? sha256(new Uint8Array(await file.arrayBuffer())) : null;
}

function runGit(cwd: string, args: readonly string[]): string | null {
  try {
    const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    return result.exitCode === 0 ? result.stdout.toString().trim() : null;
  } catch {
    return null;
  }
}

function runGitBytes(cwd: string, args: readonly string[]): Uint8Array | null {
  try {
    const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    return result.exitCode === 0 ? result.stdout : null;
  } catch {
    return null;
  }
}

function sha256(value: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

await main();
