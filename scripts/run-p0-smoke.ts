import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import { runP0SmokeSuite } from "../src/evaluation/smoke-runner.ts";
import { GbrainCliAdapter } from "../src/integrations/gbrain-adapter.ts";
import { resolveFrozenGbrainUpstreamPath } from "../src/integrations/gbrain-upstream.ts";

const projectRoot = path.resolve(import.meta.dir, "..");
const temporaryBase = path.join(projectRoot, "runtime/smoke-tmp");
const upstreamPath = resolveFrozenGbrainUpstreamPath({
  projectRoot,
  ...(Bun.env.OSBORN_GBRAIN_UPSTREAM === undefined
    ? {}
    : { override: Bun.env.OSBORN_GBRAIN_UPSTREAM }),
});

await mkdir(temporaryBase, { recursive: true });
const runtime = await mkdtemp(path.join(temporaryBase, "baseline-"));
try {
  const contentCommit = await readProjectCommit(projectRoot);
  const report = await runP0SmokeSuite({
    adapter: new GbrainCliAdapter({
      upstreamPath,
      homePath: path.join(runtime, "gbrain-home"),
      commandTimeoutMs: 120_000,
      queryTimeoutMs: 15_000,
    }),
    corpusRoot: path.join(projectRoot, "fixtures/canonical"),
    questionSetPath: path.join(projectRoot, "fixtures/smoke/p0-questions.yaml"),
    markdownRoot: path.join(runtime, "markdown"),
    contentCommit,
    projectionBuiltAt: new Date().toISOString(),
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.summary.failed > 0) process.exitCode = 1;
} finally {
  await rm(runtime, { recursive: true, force: true });
}

async function readProjectCommit(cwd: string): Promise<string> {
  const subprocess = Bun.spawn(["git", "rev-parse", "HEAD"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout] = await Promise.all([
    subprocess.exited,
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
  ]);
  const commit = stdout.trim();
  if (exitCode !== 0 || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error("Could not resolve the project content commit.");
  }
  return commit;
}
