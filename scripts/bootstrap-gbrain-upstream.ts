import path from "node:path";

import {
  FROZEN_GBRAIN_COMMIT,
  FROZEN_GBRAIN_URL,
  FROZEN_GBRAIN_VERSION,
  resolveFrozenGbrainUpstreamPath,
  validateFrozenGbrainIdentity,
} from "../src/integrations/gbrain-upstream.ts";

const projectRoot = path.resolve(import.meta.dir, "..");
const upstreamPath = resolveFrozenGbrainUpstreamPath({ projectRoot });

async function run(command: readonly string[], cwd: string): Promise<string> {
  const process = Bun.spawn([...command], { cwd, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(
      `${command[0]} failed with exit ${exitCode}: ${stderr.trim() || stdout.trim() || "no output"}`,
    );
  }
  return stdout.trim();
}

const configuredUrl = await run(
  ["git", "config", "-f", ".gitmodules", "--get", "submodule.vendor/gbrain.url"],
  projectRoot,
);
if (configuredUrl !== FROZEN_GBRAIN_URL) {
  throw new Error(
    `Frozen gbrain URL mismatch: expected ${FROZEN_GBRAIN_URL}, received ${configuredUrl || "empty"}.`,
  );
}

await run(
  ["git", "submodule", "update", "--init", "--recursive", "--", "vendor/gbrain"],
  projectRoot,
);
const initialIdentity = validateFrozenGbrainIdentity({
  commit: await run(["git", "rev-parse", "HEAD"], upstreamPath),
  version: await Bun.file(path.join(upstreamPath, "VERSION")).text(),
  status: await run(["git", "status", "--porcelain"], upstreamPath),
});

await run(["bun", "install", "--frozen-lockfile"], upstreamPath);
validateFrozenGbrainIdentity({
  commit: await run(["git", "rev-parse", "HEAD"], upstreamPath),
  version: await Bun.file(path.join(upstreamPath, "VERSION")).text(),
  status: await run(["git", "status", "--porcelain"], upstreamPath),
});

console.log(
  JSON.stringify(
    {
      status: "ready",
      upstreamPath,
      url: configuredUrl,
      commit: initialIdentity.commit,
      version: initialIdentity.version,
      expectedCommit: FROZEN_GBRAIN_COMMIT,
      expectedVersion: FROZEN_GBRAIN_VERSION,
    },
    null,
    2,
  ),
);
