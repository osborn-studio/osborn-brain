import path from "node:path";

import {
  emptyValueObservationSet,
  evaluateValueObservation,
  loadValueObservationSet,
} from "../src/evaluation/value-observation.ts";

const projectRoot = path.resolve(import.meta.dir, "..");
const evidenceIndex = Bun.argv.indexOf("--evidence");
const evidencePath = path.resolve(
  evidenceIndex >= 0
    ? (Bun.argv[evidenceIndex + 1] ?? "")
    : path.join(projectRoot, "runtime", "value-observations.json"),
);
const evidence = (await Bun.file(evidencePath).exists())
  ? await loadValueObservationSet(evidencePath)
  : emptyValueObservationSet();
const report = evaluateValueObservation(evidence);

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (report.decision === "ITERATE" || report.decision === "STOP") process.exitCode = 1;
