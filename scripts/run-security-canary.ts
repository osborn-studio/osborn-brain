import { homedir } from "node:os";
import path from "node:path";

import { resolveFrozenGbrainUpstreamPath } from "../src/integrations/gbrain-upstream.ts";
import { runSecurityCanary } from "../src/security/security-canary.ts";

const projectRoot = path.resolve(import.meta.dir, "..");
const upstreamIndex = Bun.argv.indexOf("--upstream");
const upstreamArgument = upstreamIndex >= 0 ? Bun.argv[upstreamIndex + 1] : undefined;
const upstreamPath = resolveFrozenGbrainUpstreamPath({
  projectRoot,
  ...(upstreamArgument === undefined ? {} : { override: upstreamArgument }),
});
const report = await runSecurityCanary({
  projectRoot,
  upstreamPath,
  globalConfigPath: path.join(homedir(), ".gbrain", "config.json"),
  attachmentPath: path.join(
    homedir(),
    ".codex/attachments/2016ee92-831f-46ec-9b51-c78d3a889456/pasted-text.txt",
  ),
  temporaryRoot: path.join(projectRoot, "runtime", "test-tmp"),
});

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (report.status !== "PASS") process.exitCode = 1;
