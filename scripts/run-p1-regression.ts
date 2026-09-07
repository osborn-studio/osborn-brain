import path from "node:path";

import { runP1RegressionSuite } from "../src/evaluation/regression-suite.ts";

const projectRoot = path.resolve(import.meta.dir, "..");
const contentCommit = await readProjectCommit(projectRoot);
const report = await runP1RegressionSuite({
  candidateLockPath: path.join(projectRoot, "config/heldout-candidate-lock.json"),
  contentCommit,
  corpusRoot: path.join(projectRoot, "fixtures/canonical"),
  projectRoot,
  questionSetPath: path.join(projectRoot, "fixtures/regression/p1-questions.yaml"),
  projectionBuiltAt: new Date().toISOString(),
});

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (report.status !== "PASS") process.exitCode = 1;

async function readProjectCommit(cwd: string): Promise<string> {
  const subprocess = Bun.spawn(["git", "rev-parse", "HEAD"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout] = await Promise.all([
    subprocess.exited,
    new Response(subprocess.stdout).text(),
  ]);
  const commit = stdout.trim();
  if (exitCode !== 0 || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error("Could not resolve the project content commit.");
  }
  return commit;
}
