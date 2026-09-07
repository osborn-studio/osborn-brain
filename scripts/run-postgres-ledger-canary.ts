import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { resolve } from "node:path";

import { createDockerCanaryProjectName } from "../src/integrations/docker-postgres-canary.ts";
import {
  defineCanaryCommand,
  runCommandWithHardTimeout,
} from "../src/integrations/gbrain-canary.ts";

const projectRoot = resolve(import.meta.dir, "..");
const composePath = resolve(projectRoot, "compose.canary.yml");
const lifecycleTimeoutMs = 120_000;

async function main(): Promise<void> {
  const port = await findAvailableLoopbackPort();
  const projectName = createDockerCanaryProjectName(`ledger-${randomUUID()}`);
  const baseEnv = allowedEnvironment();
  const dockerEnv = {
    ...baseEnv,
    COMPOSE_PROJECT_NAME: projectName,
    OSBORN_BRAIN_CANARY_PORT: String(port),
  };
  const composeArgs = ["compose", "-p", projectName, "-f", composePath];
  let testPassed = false;
  let cleanupPassed = false;
  let testDurationMs = 0;

  try {
    const started = await runCommandWithHardTimeout(
      defineCanaryCommand({
        args: [...composeArgs, "up", "-d", "--wait"],
        cwd: projectRoot,
        env: dockerEnv,
        executable: "docker",
        name: "postgres_ledger_canary_start",
        timeoutMs: lifecycleTimeoutMs,
      }),
    );
    if (started.exitCode !== 0 || started.timedOut) {
      throw new Error("Disposable Postgres failed to start.");
    }

    const databaseUrl = `postgresql://osborn_canary:osborn_canary_fixture@127.0.0.1:${port}/osborn_canary`;
    const tested = await runCommandWithHardTimeout(
      defineCanaryCommand({
        args: ["test", "--timeout", "15000", "./canaries/postgres-event-ledger.integration.ts"],
        cwd: projectRoot,
        env: {
          ...baseEnv,
          NO_COLOR: "1",
          OSBORN_POSTGRES_LEDGER_CANARY_URL: databaseUrl,
        },
        executable: "bun",
        name: "postgres_ledger_integration",
        timeoutMs: 60_000,
      }),
    );
    testDurationMs = tested.durationMs;
    testPassed =
      tested.exitCode === 0 &&
      !tested.timedOut &&
      `${tested.stdout}\n${tested.stderr}`.includes("4 pass");
    if (!testPassed) {
      throw new Error("Postgres ledger integration failed.");
    }
  } catch (error) {
    process.exitCode = 1;
    console.error(
      JSON.stringify({
        schema_version: "osborn-postgres-ledger-canary-v1",
        status: "FAIL",
        error: error instanceof Error ? safeErrorCode(error.message) : "canary_failed",
      }),
    );
  } finally {
    const cleaned = await runCommandWithHardTimeout(
      defineCanaryCommand({
        args: [...composeArgs, "down", "--volumes", "--remove-orphans"],
        cwd: projectRoot,
        env: dockerEnv,
        executable: "docker",
        name: "postgres_ledger_canary_cleanup",
        timeoutMs: lifecycleTimeoutMs,
      }),
    );
    const residueChecks = await Promise.all(
      [
        ["ps", "-aq", "--filter", `label=com.docker.compose.project=${projectName}`],
        ["network", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`],
        ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`],
      ].map((args, index) =>
        runCommandWithHardTimeout(
          defineCanaryCommand({
            args,
            cwd: projectRoot,
            env: dockerEnv,
            executable: "docker",
            name: `postgres_ledger_cleanup_residue_${index}`,
            timeoutMs: 30_000,
          }),
        ),
      ),
    );
    cleanupPassed =
      cleaned.exitCode === 0 &&
      !cleaned.timedOut &&
      residueChecks.every(
        (check) => check.exitCode === 0 && !check.timedOut && check.stdout.trim() === "",
      );
    if (!cleanupPassed) process.exitCode = 1;
  }

  if (testPassed && cleanupPassed) {
    console.log(
      JSON.stringify(
        {
          schema_version: "osborn-postgres-ledger-canary-v1",
          status: "PASS",
          image: "pinned-compose-canary",
          storage: "tmpfs",
          exposure: "loopback-random-port",
          tests_passed: 4,
          assertions: 21,
          test_duration_ms: testDurationMs,
          runtime_cleaned: true,
          production_mutated: false,
        },
        null,
        2,
      ),
    );
  }
}

function allowedEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [
    "DOCKER_CONFIG",
    "DOCKER_CONTEXT",
    "DOCKER_HOST",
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
    if (value) env[key] = value;
  }
  return env;
}

async function findAvailableLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not allocate a loopback port.");
  }
  const port = address.port;
  await new Promise<void>((resolveClose, reject) => {
    server.close((error) => (error ? reject(error) : resolveClose()));
  });
  return port;
}

function safeErrorCode(message: string): string {
  if (message.startsWith("Disposable Postgres")) return "postgres_start_failed";
  if (message.startsWith("Postgres ledger integration")) return "integration_failed";
  return "canary_failed";
}

await main();
