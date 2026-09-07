import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { loadCanonicalFixtureCorpus } from "../src/fixtures/canonical-fixtures.ts";
import {
  type CanaryCommandResult,
  defineCanaryCommand,
  runCommandWithHardTimeout,
} from "../src/integrations/gbrain-canary.ts";
import { resolveIsolatedGbrainHome } from "../src/integrations/gbrain-environment.ts";
import {
  evaluateGbrainSchemaCanary,
  type GbrainSchemaCanaryEvidence,
  type SchemaTypeCounts,
} from "../src/integrations/gbrain-schema-canary.ts";
import {
  OSBORN_CANONICAL_TYPES,
  planGeneratedFixtureBackfill,
} from "../src/schema/osborn-core-pack.ts";

const EXPECTED_UPSTREAM_COMMIT = "f72de97943eb9dc1292a80f85d19db7e311855dc";
const EXPECTED_UPSTREAM_VERSION = "0.42.62.0";
const DEFAULT_TIMEOUT_MS = 60_000;
const LONG_TIMEOUT_MS = 180_000;
const GENERATED_COMPANY_PROBE = {
  baselineContent:
    "---\nschema_version: osborn-core-v1\ncanonical_id: cnt_01J00000000000000000000000\ntitle: Generated Company Schema Probe\nprovenance:\n  - source_url: fixture://schema-pack/company-probe\n---\n\nSYNTHETIC FIXTURE — generated only to exercise the company prefix during schema backfill.\n",
  sourcePath: "companies/00_schema-probe/company.md",
} as const;

interface Options {
  readonly keep: boolean;
  readonly upstream: string;
}

interface RecordedStep extends CanaryCommandResult {
  readonly passed: boolean;
}

interface EngineLike {
  connect(config: { database_path: string; engine: "pglite" }): Promise<void>;
  disconnect(): Promise<void>;
  executeRaw<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

interface PageSnapshotRow {
  readonly id: string;
  readonly source_path: string | null;
  readonly type: string | null;
}

interface SchemaSyncResult {
  readonly apply: boolean;
  readonly pack_identity: string | null;
  readonly total_applied: number;
  readonly total_would_apply: number;
}

function parseArguments(args: string[]): Options {
  const upstreamIndex = args.indexOf("--upstream");
  const upstream = upstreamIndex >= 0 ? args[upstreamIndex + 1] : undefined;
  if (!upstream) {
    throw new Error(
      "Usage: bun run scripts/run-gbrain-schema-canary.ts --upstream <frozen-gbrain-clone> [--keep]",
    );
  }
  return { keep: args.includes("--keep"), upstream: resolve(upstream) };
}

function isolatedEnvironment(runRoot: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["LANG", "LC_ALL", "PATH", "SHELL", "TEMP", "TMP", "TMPDIR", "USER"]) {
    const value = Bun.env[key];
    if (value) env[key] = value;
  }
  return {
    ...env,
    GBRAIN_HOME: runRoot,
    GBRAIN_INIT_SKIP_EMBED_CHECK: "1",
    GBRAIN_NO_ONBOARD_NUDGE: "1",
    NO_COLOR: "1",
  };
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function optionalFileHash(filePath: string): string {
  return existsSync(filePath) ? `sha256:${sha256(readFileSync(filePath))}` : "missing";
}

function corpusHash(notes: readonly { content: string; path: string }[]): string {
  return `sha256:${sha256(
    notes.map(({ content, path: notePath }) => `${notePath}\u0000${sha256(content)}`).join("\n"),
  )}`;
}

function parseJson<T>(step: RecordedStep): T {
  try {
    return JSON.parse(step.stdout) as T;
  } catch {
    throw new Error(`Step ${step.name} did not emit JSON: ${step.stdout.slice(0, 500)}`);
  }
}

async function withUpstreamEngine<T>(
  upstream: string,
  databasePath: string,
  operation: (engine: EngineLike) => Promise<T>,
): Promise<T> {
  const factoryUrl = pathToFileURL(join(upstream, "src", "core", "engine-factory.ts")).href;
  const factory = (await import(factoryUrl)) as {
    createEngine(config: { database_path: string; engine: "pglite" }): Promise<EngineLike>;
  };
  const engine = await factory.createEngine({ database_path: databasePath, engine: "pglite" });
  await engine.connect({ database_path: databasePath, engine: "pglite" });
  try {
    return await operation(engine);
  } finally {
    await engine.disconnect();
  }
}

async function makeFixtureRowsUntyped(
  upstream: string,
  databasePath: string,
  expectedCount: number,
): Promise<PageSnapshotRow[]> {
  return withUpstreamEngine(upstream, databasePath, async (engine) => {
    const before = await readPageSnapshot(engine);
    if (before.length !== expectedCount) {
      throw new Error(
        `Expected ${expectedCount} generated rows before backfill, received ${before.length}`,
      );
    }
    await engine.executeRaw("UPDATE pages SET type = '' WHERE deleted_at IS NULL");
    const snapshot = await readPageSnapshot(engine);
    if (snapshot.some(({ type }) => type !== "")) {
      throw new Error("Failed to prepare an untyped generated-fixture baseline");
    }
    return snapshot;
  });
}

async function readTypedState(
  upstream: string,
  databasePath: string,
): Promise<{ readonly counts: SchemaTypeCounts; readonly untyped: number }> {
  return withUpstreamEngine(upstream, databasePath, async (engine) => {
    const rows = await engine.executeRaw<{ count: string; type: string | null }>(
      "SELECT type, COUNT(*)::text AS count FROM pages WHERE deleted_at IS NULL GROUP BY type ORDER BY type NULLS FIRST",
    );
    const counts = Object.fromEntries(OSBORN_CANONICAL_TYPES.map((type) => [type, 0])) as Record<
      (typeof OSBORN_CANONICAL_TYPES)[number],
      number
    >;
    let untyped = 0;
    for (const row of rows) {
      const count = Number(row.count);
      if (row.type === null || row.type === "") {
        untyped += count;
      } else if (OSBORN_CANONICAL_TYPES.includes(row.type as keyof typeof counts)) {
        counts[row.type as keyof typeof counts] = count;
      } else {
        throw new Error(`Unexpected page type after schema backfill: ${row.type}`);
      }
    }
    return { counts, untyped };
  });
}

async function runSchemaSyncCore(
  upstream: string,
  databasePath: string,
  apply: boolean,
): Promise<SchemaSyncResult> {
  return withUpstreamEngine(upstream, databasePath, async (engine) => {
    const syncUrl = pathToFileURL(join(upstream, "src", "core", "schema-pack", "sync.ts")).href;
    const syncModule = (await import(syncUrl)) as {
      runSyncCore(
        context: Record<string, unknown>,
        options: { apply: boolean },
      ): Promise<SchemaSyncResult>;
    };
    return syncModule.runSyncCore(
      {
        config: {},
        dryRun: false,
        engine,
        logger: console,
        remote: false,
      },
      { apply },
    );
  });
}

async function restorePageSnapshot(
  upstream: string,
  databasePath: string,
  expected: readonly PageSnapshotRow[],
): Promise<boolean> {
  return withUpstreamEngine(upstream, databasePath, async (engine) => {
    await engine.executeRaw("UPDATE pages SET type = '' WHERE deleted_at IS NULL");
    const restored = await readPageSnapshot(engine);
    return stableStringify(restored) === stableStringify(expected);
  });
}

async function readPageSnapshot(engine: EngineLike): Promise<PageSnapshotRow[]> {
  return engine.executeRaw<PageSnapshotRow>(
    "SELECT id::text AS id, source_path, type FROM pages WHERE deleted_at IS NULL ORDER BY id",
  );
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

async function main(): Promise<void> {
  const options = parseArguments(Bun.argv.slice(2));
  const cliPath = join(options.upstream, "src", "cli.ts");
  const versionPath = join(options.upstream, "VERSION");
  if (!existsSync(cliPath) || !existsSync(versionPath)) {
    throw new Error(`Not a frozen gbrain source checkout: ${options.upstream}`);
  }

  const projectRoot = resolve(import.meta.dir, "..");
  const fixtureRoot = join(projectRoot, "fixtures", "canonical");
  const packSourcePath = join(projectRoot, "schema-packs", "osborn-core-v1", "pack.json");
  const globalConfigPath = join(homedir(), ".gbrain", "config.json");
  const tmpRoot = join(projectRoot, "runtime", "test-tmp");
  mkdirSync(tmpRoot, { recursive: true });
  const runRoot = resolveIsolatedGbrainHome(mkdtempSync(join(tmpRoot, "schema-canary-")));
  process.env.GBRAIN_HOME = runRoot;
  const sourceDir = join(runRoot, "generated-fixtures");
  const installedPackPath = join(runRoot, ".gbrain", "schema-packs", "osborn-core-v1", "pack.json");
  const environment = isolatedEnvironment(runRoot);
  const steps: RecordedStep[] = [];

  const initialCorpus = await loadCanonicalFixtureCorpus(fixtureRoot);
  const initialFixtureHash = corpusHash(initialCorpus);
  const initialPackHash = optionalFileHash(packSourcePath);
  const initialGlobalConfigHash = optionalFileHash(globalConfigPath);
  const plan = planGeneratedFixtureBackfill(initialCorpus);
  const generatedBackfill = [...plan, GENERATED_COMPANY_PROBE];

  const run = async (
    name: string,
    executable: string,
    args: string[],
    optionsOverride: { cwd?: string; timeoutMs?: number } = {},
  ): Promise<RecordedStep> => {
    const result = await runCommandWithHardTimeout(
      defineCanaryCommand({
        args,
        cwd: optionsOverride.cwd ?? options.upstream,
        env: environment,
        executable,
        name,
        timeoutMs: optionsOverride.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      }),
    );
    const recorded = {
      ...result,
      passed: !result.timedOut && result.exitCode === 0,
    };
    steps.push(recorded);
    if (!recorded.passed) {
      throw new Error(
        `Canary step failed: ${name} (exit=${result.exitCode}, timedOut=${result.timedOut})\n` +
          `stdout=${result.stdout}\nstderr=${result.stderr}`,
      );
    }
    return recorded;
  };

  const gbrain = (
    name: string,
    args: string[],
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<RecordedStep> =>
    run(name, "bun", ["run", cliPath, ...args], { cwd: options.upstream, timeoutMs });

  let report: Record<string, unknown>;
  try {
    mkdirSync(dirname(installedPackPath), { recursive: true });
    copyFileSync(packSourcePath, installedPackPath);
    for (const item of generatedBackfill) {
      const target = join(sourceDir, item.sourcePath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, item.baselineContent, "utf8");
    }

    await run("source_git_init", "git", ["init", "-q", "-b", "main", sourceDir]);
    await run(
      "source_git_email",
      "git",
      ["config", "user.email", "schema-canary@example.invalid"],
      { cwd: sourceDir },
    );
    await run("source_git_name", "git", ["config", "user.name", "OSBORN Schema Canary"], {
      cwd: sourceDir,
    });
    await run("source_git_add", "git", ["add", "-A"], { cwd: sourceDir });
    await run("source_git_commit", "git", ["commit", "-q", "-m", "seed generated fixtures"], {
      cwd: sourceDir,
    });

    const upstreamCommit = await run("upstream_commit", "git", ["rev-parse", "HEAD"]);
    if (upstreamCommit.stdout.trim() !== EXPECTED_UPSTREAM_COMMIT) {
      throw new Error(`Unexpected frozen gbrain commit: ${upstreamCommit.stdout.trim()}`);
    }
    const upstreamVersion = await gbrain("upstream_version", ["version"]);
    if (!upstreamVersion.stdout.includes(EXPECTED_UPSTREAM_VERSION)) {
      throw new Error(`Unexpected frozen gbrain version: ${upstreamVersion.stdout.trim()}`);
    }

    const validate = await gbrain("schema_validate", ["schema", "validate", "osborn-core-v1"]);
    const lint = parseJson<{ errors: unknown[]; ok: boolean; warnings: unknown[] }>(
      await gbrain("schema_lint", ["schema", "lint", "osborn-core-v1", "--json"]),
    );

    await gbrain(
      "init_pglite",
      [
        "init",
        "--pglite",
        "--repo",
        sourceDir,
        "--schema-pack",
        "gbrain-base",
        "--no-embedding",
        "--yes",
        "--json",
      ],
      LONG_TIMEOUT_MS,
    );
    await gbrain("activate_baseline_pack", ["schema", "use", "gbrain-base"]);
    await gbrain(
      "import_generated_fixtures",
      ["import", sourceDir, "--no-embed", "--progress-json"],
      LONG_TIMEOUT_MS,
    );

    const isolatedConfigPath = join(runRoot, ".gbrain", "config.json");
    const isolatedConfig = JSON.parse(readFileSync(isolatedConfigPath, "utf8")) as {
      database_path?: string;
    };
    if (!isolatedConfig.database_path) throw new Error("Isolated PGLite database path missing");
    const databasePath = isolatedConfig.database_path;
    const untypedSnapshot = await makeFixtureRowsUntyped(
      options.upstream,
      databasePath,
      generatedBackfill.length,
    );

    await gbrain("activate_osborn_pack", ["schema", "use", "osborn-core-v1"]);
    const active = await gbrain("schema_active", ["schema", "active"]);
    const identityMatch = active.stdout.match(/Pack identity:\s*(\S+)/);
    const packIdentity = identityMatch?.[1] ?? "missing";

    const cliDryRun = parseJson<{ total_applied: number; total_would_apply: number }>(
      await gbrain("schema_sync_dry_run", ["schema", "sync", "--json"]),
    );
    if (cliDryRun.total_would_apply !== 0) {
      throw new Error("Frozen PGLite schema CLI database_path defect was not reproduced");
    }
    const dryRun = await runSchemaSyncCore(options.upstream, databasePath, false);
    const applied = await runSchemaSyncCore(options.upstream, databasePath, true);
    const idempotent = await runSchemaSyncCore(options.upstream, databasePath, true);
    const typed = await readTypedState(options.upstream, databasePath);
    if (typed.untyped !== 0) throw new Error(`Schema backfill left ${typed.untyped} rows untyped`);

    const downgrade = parseJson<{ downgraded_to: string }>(
      await gbrain("schema_downgrade", ["schema", "downgrade", "--to", "gbrain-base", "--json"]),
    );
    await gbrain("schema_active_after_downgrade", ["schema", "active"]);
    const dataSnapshotRestored = await restorePageSnapshot(
      options.upstream,
      databasePath,
      untypedSnapshot,
    );

    const finalCorpus = await loadCanonicalFixtureCorpus(fixtureRoot);
    const fixtureHashesUnchanged = corpusHash(finalCorpus) === initialFixtureHash;
    const packSourceUnchanged = optionalFileHash(packSourcePath) === initialPackHash;
    const productionConfigUnchanged =
      optionalFileHash(globalConfigPath) === initialGlobalConfigHash;
    const evidence: GbrainSchemaCanaryEvidence = {
      applyTotal: applied.total_applied,
      canonicalFixtureCount: plan.length,
      configDowngradedTo: downgrade.downgraded_to,
      dataSnapshotRestored,
      dryRunTotal: dryRun.total_would_apply,
      fixtureHashesUnchanged: fixtureHashesUnchanged && packSourceUnchanged,
      generatedProbeCount: generatedBackfill.length - plan.length,
      idempotentApplyTotal: idempotent.total_applied,
      lintErrors: lint.errors.length,
      lintWarnings: lint.warnings.length,
      manifestValid: validate.stdout.includes("valid manifest") && lint.ok,
      packSourceUnchanged,
      packIdentity,
      productionConfigUnchanged,
      typeCounts: typed.counts,
    };
    const decision = evaluateGbrainSchemaCanary(evidence);
    report = {
      ...decision,
      cleanup: !options.keep,
      evidence,
      frozen_upstream: {
        commit: EXPECTED_UPSTREAM_COMMIT,
        version: EXPECTED_UPSTREAM_VERSION,
      },
      frozen_upstream_defects: {
        schema_cli_omits_pglite_database_path: true,
        schema_cli_observed_would_apply: cliDryRun.total_would_apply,
        workaround: "official runSyncCore with explicit isolated PGLite engine",
      },
      generated_source_mutated: true,
      keep: options.keep,
      production_mutated: false,
      rollback_semantics: {
        config: "gbrain schema downgrade --to gbrain-base",
        data: "restore pre-apply pages.type snapshot",
      },
      run_root: options.keep ? runRoot : null,
      steps,
    };
  } catch (error) {
    const productionConfigChanged = optionalFileHash(globalConfigPath) !== initialGlobalConfigHash;
    report = {
      cleanup: !options.keep,
      error: error instanceof Error ? error.message : String(error),
      frozen_upstream: {
        commit: EXPECTED_UPSTREAM_COMMIT,
        version: EXPECTED_UPSTREAM_VERSION,
      },
      keep: options.keep,
      production_mutated: productionConfigChanged,
      run_root: options.keep ? runRoot : null,
      schema_version: 1,
      status: "FAIL",
      steps,
    };
  } finally {
    if (!options.keep) rmSync(runRoot, { force: true, recursive: true });
  }

  console.log(JSON.stringify(report, null, 2));
  if (report.status !== "PASS") process.exitCode = 1;
}

await main();
