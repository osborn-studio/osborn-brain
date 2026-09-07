import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  CANARY_POSTGRES_IMAGE,
  createDockerCanaryProjectName,
} from "../src/integrations/docker-postgres-canary.ts";
import {
  type CanaryCommandResult,
  defineCanaryCommand,
  runCommandWithHardTimeout,
} from "../src/integrations/gbrain-canary.ts";

const DEFAULT_TIMEOUT_MS = 60_000;
const LIFECYCLE_TIMEOUT_MS = 120_000;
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
      "Usage: bun run scripts/run-gbrain-docker-postgres-canary.ts --upstream <gbrain-clone> [--keep]",
    );
  }

  return { keep: args.includes("--keep"), upstream: resolve(upstream) };
}

function baseEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [
    "DOCKER_CONFIG",
    "DOCKER_CONTEXT",
    "DOCKER_HOST",
    "HOME",
    "LANG",
    "LC_ALL",
    "PATH",
    "SHELL",
    "TEMP",
    "TMP",
    "TMPDIR",
    "USER",
  ]) {
    const value = Bun.env[key];
    if (value) {
      env[key] = value;
    }
  }
  return env;
}

async function findAvailableLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not allocate a loopback port for Docker Postgres");
  }
  const port = address.port;
  await new Promise<void>((resolveClose, reject) => {
    server.close((error) => (error ? reject(error) : resolveClose()));
  });
  return port;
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
  const composePath = resolve(import.meta.dir, "../compose.canary.yml");
  if (!existsSync(cliPath) || !existsSync(composePath)) {
    throw new Error("Frozen gbrain CLI or compose.canary.yml is missing");
  }

  const runRoot = mkdtempSync(join(tmpdir(), "osborn-brain-postgres-canary-"));
  const sourceDir = join(runRoot, "source");
  const port = await findAvailableLoopbackPort();
  const projectName = createDockerCanaryProjectName(randomUUID());
  const fixturePassword = "osborn_canary_fixture";
  const databaseUrl = [
    "postgresql://osborn_canary:",
    fixturePassword,
    "@127.0.0.1:",
    String(port),
    "/osborn_canary",
  ].join("");
  const dockerEnv = {
    ...baseEnvironment(),
    COMPOSE_PROJECT_NAME: projectName,
    OSBORN_BRAIN_CANARY_PORT: String(port),
  };
  const gbrainEnv = {
    ...baseEnvironment(),
    DATABASE_URL: databaseUrl,
    GBRAIN_DATABASE_URL: databaseUrl,
    GBRAIN_HOME: runRoot,
    GBRAIN_INIT_SKIP_EMBED_CHECK: "1",
    GBRAIN_NO_ONBOARD_NUDGE: "1",
    NO_COLOR: "1",
  };
  const steps: RecordedStep[] = [];
  let cleanupComplete = false;
  let report: Record<string, unknown> | undefined;

  const run = async (
    name: string,
    executable: string,
    args: string[],
    env: Record<string, string>,
    expectation: StepExpectation = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    cwd = options.upstream,
  ): Promise<RecordedStep> => {
    const result = await runCommandWithHardTimeout(
      defineCanaryCommand({
        args,
        cwd,
        env,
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

  const docker = (
    name: string,
    args: string[],
    expectation: StepExpectation = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ) => run(name, "docker", args, dockerEnv, expectation, timeoutMs, process.cwd());

  const compose = (
    name: string,
    args: string[],
    expectation: StepExpectation = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ) =>
    docker(
      name,
      ["compose", "-p", projectName, "-f", composePath, ...args],
      expectation,
      timeoutMs,
    );

  const gbrain = (
    name: string,
    args: string[],
    expectation: StepExpectation = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ) =>
    run(
      name,
      "bun",
      ["run", cliPath, ...args],
      gbrainEnv,
      expectation,
      timeoutMs,
      options.upstream,
    );

  const cleanupBestEffort = async () => {
    const result = await runCommandWithHardTimeout(
      defineCanaryCommand({
        args: [
          "compose",
          "-p",
          projectName,
          "-f",
          composePath,
          "down",
          "--volumes",
          "--remove-orphans",
        ],
        cwd: process.cwd(),
        env: dockerEnv,
        executable: "docker",
        name: "cleanup_fallback",
        timeoutMs: LIFECYCLE_TIMEOUT_MS,
      }),
    );
    return result.exitCode === 0 && !result.timedOut;
  };

  try {
    const hostContainersBefore = await docker("host_containers_before", [
      "ps",
      "--format",
      "{{.ID}}",
    ]);

    await run("git_init", "git", ["init", "-q", "-b", "main", sourceDir], gbrainEnv);
    await run(
      "git_identity_email",
      "git",
      ["config", "user.email", "canary@example.invalid"],
      gbrainEnv,
      {},
      DEFAULT_TIMEOUT_MS,
      sourceDir,
    );
    await run(
      "git_identity_name",
      "git",
      ["config", "user.name", "OSBORN Canary"],
      gbrainEnv,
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
    await run("git_add", "git", ["add", "-A"], gbrainEnv, {}, DEFAULT_TIMEOUT_MS, sourceDir);
    await run(
      "git_commit",
      "git",
      ["commit", "-q", "-m", "seed generated canary notes"],
      gbrainEnv,
      {},
      DEFAULT_TIMEOUT_MS,
      sourceDir,
    );

    const commit = await run("upstream_commit", "git", ["rev-parse", "HEAD"], gbrainEnv, {
      stdoutIncludes: ["f72de97943eb9dc1292a80f85d19db7e311855dc"],
    });
    const version = await gbrain("version", ["version"], {
      stdoutIncludes: ["0.42.62.0"],
    });

    await compose("compose_up", ["up", "-d", "--wait"], {}, LIFECYCLE_TIMEOUT_MS);
    await compose("compose_healthy", ["ps", "--format", "json"], {
      stdoutIncludes: ["healthy"],
    });
    await gbrain(
      "init",
      ["init", "--non-interactive", "--url", databaseUrl, "--no-embedding", "--yes", "--json"],
      { stderrExcludes: ["did not return within"] },
      LIFECYCLE_TIMEOUT_MS,
    );
    await gbrain("search_mode", ["config", "set", "search.mode", "conservative"]);
    await gbrain(
      "import_three_notes",
      ["import", sourceDir, "--no-embed", "--progress-json"],
      {},
      LIFECYCLE_TIMEOUT_MS,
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
      { stdoutIncludes: ["alpha"], stderrExcludes: ["did not return within"] },
      READ_TIMEOUT_MS,
    );
    await gbrain(
      "query",
      ["query", "OSBORN-CANARY-ALPHA-SIGNAL", "--limit", "3", "--no-expand"],
      { stdoutIncludes: ["alpha"], stderrExcludes: ["did not return within"] },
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
      { stdoutIncludes: ["renamed-alpha"], stdoutExcludes: ["[alpha]"] },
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

    await compose(
      "rebuild_destroy_projection",
      ["down", "--volumes", "--remove-orphans"],
      {},
      LIFECYCLE_TIMEOUT_MS,
    );
    await compose("rebuild_start_empty", ["up", "-d", "--wait"], {}, LIFECYCLE_TIMEOUT_MS);
    await gbrain(
      "rebuild_init",
      [
        "init",
        "--force",
        "--non-interactive",
        "--url",
        databaseUrl,
        "--no-embedding",
        "--yes",
        "--json",
      ],
      { stderrExcludes: ["did not return within"] },
      LIFECYCLE_TIMEOUT_MS,
    );
    await gbrain(
      "reimport_after_rebuild",
      ["import", sourceDir, "--no-embed", "--progress-json"],
      {},
      LIFECYCLE_TIMEOUT_MS,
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
      LIFECYCLE_TIMEOUT_MS,
    );

    await compose(
      "cleanup_down",
      ["down", "--volumes", "--remove-orphans"],
      {},
      LIFECYCLE_TIMEOUT_MS,
    );
    const cleanupContainers = await compose("cleanup_containers", ["ps", "-aq"], {
      stdoutIncludes: [],
    });
    if (cleanupContainers.stdout.trim() !== "") {
      throw new Error(`Canary containers remain after cleanup: ${cleanupContainers.stdout}`);
    }
    const cleanupVolumes = await docker(
      "cleanup_volumes",
      ["volume", "ls", "--filter", `label=com.docker.compose.project=${projectName}`, "-q"],
      {},
    );
    if (cleanupVolumes.stdout.trim() !== "") {
      throw new Error(`Canary volumes remain after cleanup: ${cleanupVolumes.stdout}`);
    }
    const hostContainersAfter = await docker("host_containers_after", [
      "ps",
      "--format",
      "{{.ID}}",
    ]);
    const beforeIds = hostContainersBefore.stdout.trim().split(/\s+/).filter(Boolean).sort();
    const afterIds = hostContainersAfter.stdout.trim().split(/\s+/).filter(Boolean).sort();
    if (JSON.stringify(beforeIds) !== JSON.stringify(afterIds)) {
      throw new Error("Pre-existing running container set changed during the canary");
    }
    cleanupComplete = true;

    report = {
      assertions: {
        cloud_model_keys_present: Object.keys(gbrainEnv).some((key) =>
          /(?:API_KEY|PASSWORD|SECRET|TOKEN)$/i.test(key),
        ),
        deleted_page_hidden_before_rebuild: true,
        deleted_source_page_returns_after_rebuild: true,
        every_step_had_hard_timeout: steps.every((step) => step.timeoutMs > 0),
        native_page_rename_available: false,
        preexisting_containers_unchanged: true,
        query_exited_without_timeout:
          steps.find((step) => step.name === "query")?.timedOut === false,
        temporary_containers_removed: true,
        temporary_volumes_removed: true,
        timeline_database_event_survived_rebuild:
          timelineAfterRebuild.stdout.includes("Canary alpha milestone"),
      },
      compose: {
        image: CANARY_POSTGRES_IMAGE,
        loopback_port: port,
        project_name: projectName,
        storage: "tmpfs",
      },
      doctor_exit_code: doctor.exitCode,
      engine: "postgres",
      fixture_count: 3,
      gaps: [
        "No native page rename operation is exposed; compatibility requires put-new plus soft-delete-old.",
        "A DB-only soft delete is not durable across rebuild when the source Markdown still exists.",
        "A DB-only timeline event does not survive an empty-projection rebuild unless materialized to source.",
      ],
      isolation: {
        cloud_model_keys: "cleared",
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
    if (!cleanupComplete) {
      cleanupComplete = await cleanupBestEffort();
    }
    if (!options.keep) {
      rmSync(runRoot, { force: true, recursive: true });
    }
  }

  if (!cleanupComplete || !report) {
    throw new Error("Docker Postgres canary did not complete cleanup and reporting");
  }
  console.log(JSON.stringify(report, null, 2));
}

await main();
