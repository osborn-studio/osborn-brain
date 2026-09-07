import path from "node:path";

import {
  evaluateShadowSupersedeGate,
  loadShadowSupersedeLabelSet,
} from "../src/evaluation/shadow-supersede.ts";

const projectRoot = path.resolve(import.meta.dir, "..");
const labelSet = await loadShadowSupersedeLabelSet(
  path.join(projectRoot, "fixtures/evaluation/shadow-supersede-labels.yaml"),
);
const report = evaluateShadowSupersedeGate(labelSet);
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (report.engineering_status !== "PASS") process.exitCode = 1;
