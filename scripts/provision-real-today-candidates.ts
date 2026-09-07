import path from "node:path";

import {
  provisionRealTodayCandidateBatch,
  type RealTodayCandidateBatch,
} from "../src/today/real-candidate-batch.ts";

const projectRoot = path.resolve(import.meta.dir, "..");
let runtimeDirectory = path.join(projectRoot, "runtime");
let vaultRoot = Bun.env.OSBORN_VAULT_ROOT;
let batchPath: string | undefined;
for (let index = 2; index < Bun.argv.length; index++) {
  const argument = Bun.argv[index];
  const value = Bun.argv[index + 1];
  if (
    (argument === "--runtime-dir" || argument === "--vault-root" || argument === "--batch") &&
    value !== undefined &&
    !value.startsWith("--")
  ) {
    if (argument === "--runtime-dir") runtimeDirectory = value;
    else if (argument === "--batch") batchPath = value;
    else vaultRoot = value;
    index++;
  } else {
    throw new Error(
      "Usage: provision-real-today-candidates --batch <absolute-json> --vault-root <absolute> [--runtime-dir <absolute>]",
    );
  }
}
if (!batchPath || !path.isAbsolute(batchPath)) {
  throw new Error(
    "--batch <absolute-json> is required; private candidate catalogs are not bundled.",
  );
}
if (!vaultRoot) {
  throw new Error("OSBORN_VAULT_ROOT or --vault-root is required.");
}
const realCandidateBatch: unknown = await Bun.file(batchPath).json();

const result = await provisionRealTodayCandidateBatch({
  runtimeDirectory,
  vaultRoot,
  inputPath: path.join(runtimeDirectory, "today-input.json"),
  batch: realCandidateBatch as RealTodayCandidateBatch,
});
console.log(JSON.stringify(result, null, 2));
