import { homedir } from "node:os";
import path from "node:path";

import { runP1RegressionSuite } from "../src/evaluation/regression-suite.ts";
import {
  emptyValueObservationSet,
  evaluateValueObservation,
  loadValueObservationSet,
} from "../src/evaluation/value-observation.ts";
import { evaluateGateC, gateCExitCode } from "../src/gates/gate-c.ts";
import { resolveFrozenGbrainUpstreamPath } from "../src/integrations/gbrain-upstream.ts";
import { runSecurityCanary } from "../src/security/security-canary.ts";

const projectRoot = path.resolve(import.meta.dir, "..");
const observationPath = path.join(projectRoot, "runtime", "value-observations.json");
const observations = (await Bun.file(observationPath).exists())
  ? await loadValueObservationSet(observationPath)
  : emptyValueObservationSet();
const contentCommit = await gitCommit(projectRoot);
const [regression, security] = await Promise.all([
  runP1RegressionSuite({
    candidateLockPath: path.join(projectRoot, "config", "heldout-candidate-lock.json"),
    contentCommit,
    corpusRoot: path.join(projectRoot, "fixtures", "canonical"),
    projectRoot,
    questionSetPath: path.join(projectRoot, "fixtures", "regression", "p1-questions.yaml"),
    projectionBuiltAt: new Date().toISOString(),
  }),
  runSecurityCanary({
    projectRoot,
    upstreamPath: resolveFrozenGbrainUpstreamPath({
      projectRoot,
      ...(Bun.env.OSBORN_GBRAIN_UPSTREAM === undefined
        ? {}
        : { override: Bun.env.OSBORN_GBRAIN_UPSTREAM }),
    }),
    globalConfigPath: path.join(homedir(), ".gbrain", "config.json"),
    attachmentPath: path.join(
      homedir(),
      ".codex/attachments/2016ee92-831f-46ec-9b51-c78d3a889456/pasted-text.txt",
    ),
    temporaryRoot: path.join(projectRoot, "runtime", "test-tmp"),
  }),
]);
const report = evaluateGateC({
  regression,
  security,
  longitudinal: evaluateValueObservation(observations),
});

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exitCode = gateCExitCode(report);

async function gitCommit(cwd: string): Promise<string> {
  const process = Bun.spawn(["git", "rev-parse", "HEAD"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
  ]);
  const commit = stdout.trim();
  if (exitCode !== 0 || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error("Could not resolve the Gate C content commit.");
  }
  return commit;
}
