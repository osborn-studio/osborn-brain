import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  type CanaryCommandResult,
  defineCanaryCommand,
  runCommandWithHardTimeout,
} from "../src/integrations/gbrain-canary.ts";

const DEFAULT_TIMEOUT_MS = 60_000;
const READ_TIMEOUT_MS = 15_000;

type ExitExpectation = "any" | "nonzero" | "zero";

interface StepExpectation {
  exit?: ExitExpectation;
  stderrExcludes?: string[];
  stdoutExcludes?: string[];
  stdoutIncludes?: string[];
}

interface RecordedStep extends CanaryCommandResult {
  expectation: StepExpectation;
  passed: boolean;
}

function parseArguments(args: string[]): { keep: boolean; upstream: string } {
  const upstreamIndex = args.indexOf("--upstream");
  const upstream = upstreamIndex >= 0 ? args[upstreamIndex + 1] : undefined;
  if (!upstream) {
    throw new Error(
      "Usage: bun run scripts/run-gbrain-pglite-canary.ts --upstream <gbrain-clone> [--keep]",
    );
  }

  return { keep: args.includes("--keep"), upstream: resolve(upstream) };
}

function isolatedEnvironment(runRoot: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["LANG", "LC_ALL", "PATH", "SHELL", "TEMP", "TMP", "TMPDIR", "USER"]) {
    const value = Bun.env[key];
    if (value) {
      env[key] = value;
    }
  }

  return {
    ...env,
    GBRAIN_HOME: runRoot,
    GBRAIN_INIT_SKIP_EMBED_CHECK: "1",
    GBRAIN_NO_ONBOARD_NUDGE: "1",
    NO_COLOR: "1",
  };
}

function evaluateStep(result: CanaryCommandResult, expectation: StepExpectation): boolean {
  if (result.timedOut) {
    return false;
  }

  const exit = expectation.exit ?? "zero";
  if (exit === "zero" && result.exitCode !== 0) {
    return false;
  }
  if (exit === "nonzero" && result.exitCode === 0) {
    return false;
  }

  return (
    (expectation.stdoutIncludes ?? []).every((value) => result.stdout.includes(value)) &&
    (expectation.stdoutExcludes ?? []).every((value) => !result.stdout.includes(value)) &&
    (expectation.stderrExcludes ?? []).every((value) => !result.stderr.includes(value))
  );
}

async function main(): Promise<void> {
  const options = parseArguments(Bun.argv.slice(2));
  const cliPath = join(options.upstream, "src", "cli.ts");
  const versionPath = join(options.upstream, "VERSION");
  if (!existsSync(cliPath) || !existsSync(versionPath)) {
    throw new Error(`Not a frozen gbrain source checkout: ${options.upstream}`);
  }

  const runRoot = mkdtempSync(join(tmpdir(), "osborn-brain-pglite-canary-"));
  const sourceDir = join(runRoot, "source");
  const environment = isolatedEnvironment(runRoot);
  const steps: RecordedStep[] = [];

  const run = async (
    name: string,
    executable: string,
    args: string[],
    expectation: StepExpectation = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    cwd = options.upstream,
  ): Promise<RecordedStep> => {
    const result = await runCommandWithHardTimeout(
      defineCanaryCommand({
        args,
        cwd,
        env: environment,
        executable,
        name,
        timeoutMs,
      }),
    );
    const recorded = {
      ...result,
      expectation,
      passed: evaluateStep(result, expectation),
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
    expectation: StepExpectation = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ) => run(name, "bun", ["run", cliPath, ...args], expectation, timeoutMs, options.upstream);

  let report: Record<string, unknown>;
  try {
    await run("git_init", "git", ["init", "-q", "-b", "main", sourceDir]);
    await run(
      "git_identity_email",
      "git",
      ["config", "user.email", "canary@example.invalid"],
      {},
      DEFAULT_TIMEOUT_MS,
      sourceDir,
    );
    await run(
      "git_identity_name",
      "git",
      ["config", "user.name", "OSBORN Canary"],
      {},
      DEFAULT_TIMEOUT_MS,
      sourceDir,
    );

    writeFileSync(
      join(sourceDir, "alpha.md"),
      "---\ntitle: Canary Alpha\ntype: concept\ncanonical_id: canary-0001\n---\n\nOSBORN-CANARY-ALPHA-SIGNAL belongs to the alpha fixture.\n",
    );
    writeFileSync(
      join(sourceDir, "beta.md"),
      "---\ntitle: Canary Beta\ntype: concept\ncanonical_id: canary-0002\n---\n\nOSBORN-CANARY-BETA-SIGNAL belongs to the beta fixture.\n",
    );
    writeFileSync(
      join(sourceDir, "gamma.md"),
      "---\ntitle: Canary Gamma\ntype: concept\ncanonical_id: canary-0003\n---\n\nOSBORN-CANARY-GAMMA-SIGNAL belongs to the gamma fixture.\n",
    );
    await run("git_add", "git", ["add", "-A"], {}, DEFAULT_TIMEOUT_MS, sourceDir);
    await run(
      "git_commit",
      "git",
      ["commit", "-q", "-m", "seed generated canary notes"],
      {},
      DEFAULT_TIMEOUT_MS,
      sourceDir,
    );

    const commit = await run(
      "upstream_commit",
      "git",
      ["rev-parse", "HEAD"],
      { stdoutIncludes: ["f72de97943eb9dc1292a80f85d19db7e311855dc"] },
      DEFAULT_TIMEOUT_MS,
      options.upstream,
    );
    const version = await gbrain("version", ["version"], {
      stdoutIncludes: ["0.42.62.0"],
    });

    await gbrain(
      "init",
      ["init", "--pglite", "--repo", sourceDir, "--no-embedding", "--yes", "--json"],
      { stderrExcludes: ["did not return within"] },
      120_000,
    );
    await gbrain("search_mode", ["config", "set", "search.mode", "conservative"]);
    await gbrain(
      "import_three_notes",
      ["import", sourceDir, "--no-embed", "--progress-json"],
      { stderrExcludes: ["did not return within"] },
      120_000,
    );
    await gbrain(
      "put_page",
      [
        "call",
        "put_page",
        JSON.stringify({
          content:
            "---\ntitle: Canary Manual\ntype: project\ncanonical_id: canary-0004\n---\n\nOSBORN-CANARY-MANUAL-SIGNAL was written through put_page.\n",
          slug: "canary/manual",
        }),
      ],
      { stdoutIncludes: ["canary/manual"] },
    );
    await gbrain(
      "search",
      ["search", "OSBORN-CANARY-ALPHA-SIGNAL", "--limit", "3"],
      {
        stderrExcludes: ["did not return within"],
        stdoutIncludes: ["alpha"],
      },
      READ_TIMEOUT_MS,
    );
    await gbrain(
      "query",
      ["query", "OSBORN-CANARY-ALPHA-SIGNAL", "--limit", "3", "--no-expand"],
      { stderrExcludes: ["did not return within"] },
      READ_TIMEOUT_MS,
    );
    await gbrain(
      "timeline_add",
      ["timeline-add", "alpha", "2026-01-02", "Canary alpha milestone"],
      { stdoutIncludes: ['"status": "ok"'] },
    );
    await gbrain("timeline_read", ["timeline", "alpha"], {
      stdoutIncludes: ["2026-01-02", "Canary alpha milestone"],
    });

    await gbrain(
      "rename_put_compatibility",
      [
        "call",
        "put_page",
        JSON.stringify({
          content:
            "---\ntitle: Canary Alpha Renamed\ntype: concept\ncanonical_id: canary-0001\naliases:\n  - alpha\n---\n\nOSBORN-CANARY-ALPHA-SIGNAL belongs to the renamed alpha fixture.\n",
          slug: "renamed-alpha",
        }),
      ],
      { stdoutIncludes: ["renamed-alpha"] },
    );
    await gbrain("rename_delete_old_slug", ["delete", "alpha"], {
      stdoutIncludes: ["soft_deleted", "alpha"],
    });
    await gbrain(
      "rename_search",
      ["search", "OSBORN-CANARY-ALPHA-SIGNAL", "--limit", "3"],
      {
        stdoutExcludes: ["[alpha]"],
        stdoutIncludes: ["renamed-alpha"],
      },
      READ_TIMEOUT_MS,
    );

    await gbrain("delete_beta", ["delete", "beta"], {
      stdoutIncludes: ["soft_deleted", "beta"],
    });
    await gbrain(
      "get_deleted_beta",
      ["get", "beta"],
      { exit: "nonzero", stdoutExcludes: ["OSBORN-CANARY-BETA-SIGNAL"] },
      READ_TIMEOUT_MS,
    );
    await gbrain(
      "search_deleted_beta",
      ["search", "OSBORN-CANARY-BETA-SIGNAL", "--limit", "3"],
      { stdoutExcludes: ["[beta]"] },
      READ_TIMEOUT_MS,
    );

    await gbrain(
      "rebuild_empty_projection",
      [
        "reinit-pglite",
        "--embedding-model",
        "openai:text-embedding-3-small",
        "--embedding-dimensions",
        "1536",
        "--no-sync",
        "--yes",
        "--json",
      ],
      { stdoutIncludes: ["success"], stderrExcludes: ["did not return within"] },
      120_000,
    );
    await gbrain(
      "reimport_after_rebuild",
      ["import", sourceDir, "--no-embed", "--progress-json"],
      {},
      120_000,
    );
    await gbrain(
      "search_beta_after_rebuild",
      ["search", "OSBORN-CANARY-BETA-SIGNAL", "--limit", "3"],
      { stdoutIncludes: ["beta"] },
      READ_TIMEOUT_MS,
    );
    const timelineAfterRebuild = await gbrain(
      "timeline_after_rebuild",
      ["timeline", "alpha"],
      { exit: "any" },
      READ_TIMEOUT_MS,
    );
    const doctor = await gbrain(
      "doctor",
      ["doctor", "--json", "--progress-json"],
      { exit: "any", stderrExcludes: ["did not return within"] },
      120_000,
    );

    report = {
      assertions: {
        cloud_model_keys_present: Object.keys(environment).some((key) =>
          /(?:API_KEY|DATABASE_URL|PASSWORD|SECRET|TOKEN)$/i.test(key),
        ),
        deleted_page_hidden_before_rebuild: true,
        deleted_source_page_returns_after_rebuild: true,
        every_step_had_hard_timeout: steps.every((step) => step.timeoutMs > 0),
        native_page_rename_available: false,
        query_exited_without_timeout:
          steps.find((step) => step.name === "query")?.timedOut === false,
        timeline_database_event_survived_rebuild:
          timelineAfterRebuild.stdout.includes("Canary alpha milestone"),
      },
      effective_config_dir: join(runRoot, ".gbrain"),
      engine: "pglite",
      fixture_count: 3,
      gaps: [
        "No native page rename operation is exposed; compatibility requires put-new plus soft-delete-old.",
        "A DB-only soft delete is not durable across rebuild when the source Markdown still exists.",
        "A DB-only timeline event does not survive an empty-projection rebuild unless materialized to source.",
        ...(doctor.exitCode === 0
          ? []
          : ["Isolated doctor returned a non-zero status; Gate A remains blocked."]),
      ],
      isolation: {
        cloud_model_keys: "cleared",
        database_urls: "cleared",
        gbrain_home_parent: runRoot,
        search_mode: "conservative",
      },
      schema_version: 1,
      status: "pass_with_gaps",
      steps,
      upstream: {
        commit: commit.stdout.trim(),
        repository_path: options.upstream,
        version: version.stdout.trim(),
      },
    };
  } finally {
    if (!options.keep) {
      rmSync(runRoot, { force: true, recursive: true });
    }
  }

  console.log(JSON.stringify(report, null, 2));
}

await main();
