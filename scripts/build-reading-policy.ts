import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256 } from "../src/recommendation/core.ts";

const candidate = process.argv.includes("--candidate");
const { manifest, runGoldenFixtures } = candidate
  ? await import("../src/recommendation/candidate.ts")
  : await import("../src/recommendation/manifest.ts");
const packageName = candidate
  ? "@osborn/brain-reading-policy-candidate"
  : "@osborn/brain-reading-policy";
const packageVersion = candidate ? "1.1.0" : "1.0.0";

import { generateValidatorSource } from "./build-recommendation-validator.ts";

if (readFileSync("src/recommendation/input-validator.cjs", "utf8") !== generateValidatorSource())
  throw new Error("stale_validator: run bun run scripts/build-recommendation-validator.ts");
const actualNode = spawnSync("node", ["-p", "process.versions.node"], { encoding: "utf8" });
if (actualNode.status !== 0) throw new Error(actualNode.stderr);
const ajvVersion = JSON.parse(readFileSync("node_modules/ajv/package.json", "utf8")).version;
const output = resolve(candidate ? "dist/reading-policy-candidate" : "dist/reading-policy");
mkdirSync(output, { recursive: true });
const built = await Bun.build({
  entrypoints: [candidate ? "src/recommendation/candidate.ts" : "src/recommendation/index.ts"],
  outdir: output,
  naming: "index.mjs",
  target: "node",
  format: "esm",
  minify: true,
});
if (!built.success) throw new Error(built.logs.join("\n"));
const actual = spawnSync(
  "node",
  [
    "--disallow-code-generation-from-strings",
    "--input-type=module",
    "-e",
    `import {runGoldenFixtures} from ${JSON.stringify(pathToFileURL(resolve(output, "index.mjs")).href)}; console.log(JSON.stringify(runGoldenFixtures()))`,
  ],
  { encoding: "utf8" },
);
if (actual.status !== 0) throw new Error(actual.stderr);
if (JSON.stringify(JSON.parse(actual.stdout)) !== JSON.stringify(runGoldenFixtures()))
  throw new Error("node_bundle_golden_mismatch");
writeFileSync(
  resolve(output, "package.json"),
  `${JSON.stringify({ name: packageName, version: packageVersion, private: true, type: "module", main: "./index.mjs", exports: { ".": "./index.mjs" }, engines: { node: ">=22" }, files: ["index.mjs", "manifest.json", "golden-result.json", "UNICODE-LICENSE.txt", "UNICODE-NOTICE.md", "README.md", "THIRD-PARTY-NOTICES.txt"] }, null, 2)}\n`,
);
writeFileSync(
  resolve(output, "manifest.json"),
  `${JSON.stringify(
    {
      ...manifest,
      toolchain: {
        bun: Bun.version,
        node: actualNode.stdout.trim(),
        ajv: ajvVersion,
        validator: "standalone",
      },
      validator_sha256: sha256(readFileSync("src/recommendation/input-validator.cjs", "utf8")),
      bundle_sha256: sha256(readFileSync(resolve(output, "index.mjs"), "utf8")),
    },
    null,
    2,
  )}\n`,
);
writeFileSync(
  resolve(output, "golden-result.json"),
  `${JSON.stringify(runGoldenFixtures(), null, 2)}\n`,
);
for (const name of ["UNICODE-LICENSE.txt", "UNICODE-NOTICE.md", "README.md"])
  copyFileSync(resolve("src/recommendation", name), resolve(output, name));
let notices = "Bundled dependencies; full license texts follow.\n";
for (const dep of [
  "ajv",
  "fast-uri",
  "fast-deep-equal",
  "json-schema-traverse",
  "require-from-string",
]) {
  let found = false;
  for (const name of ["LICENSE", "LICENSE.txt", "LICENSE.md", "license"]) {
    try {
      notices += `\n--- ${dep} ---\n` + readFileSync(resolve("node_modules", dep, name), "utf8");
      found = true;
      break;
    } catch {}
  }
  if (!found) throw new Error(`missing_license:${dep}`);
}
writeFileSync(resolve(output, "THIRD-PARTY-NOTICES.txt"), notices);
const pack = spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", resolve("dist")], {
  cwd: output,
  encoding: "utf8",
});
if (pack.status !== 0) throw new Error(pack.stderr);
const filename = pack.stdout.trim();
const artifact = readFileSync(resolve("dist", filename));
const listing = spawnSync("tar", ["-tf", resolve("dist", filename)], { encoding: "utf8" });
if (listing.status !== 0 || !listing.stdout.includes("package/THIRD-PARTY-NOTICES.txt"))
  throw new Error("artifact_license_missing");
writeFileSync(
  resolve(
    "dist",
    candidate ? "reading-policy-candidate-artifact.json" : "reading-policy-artifact.json",
  ),
  JSON.stringify(
    {
      filename,
      files: listing.stdout.trim().split("\n"),
      sha256: createHash("sha256").update(artifact).digest("hex"),
      integrity: "sha512-" + createHash("sha512").update(artifact).digest("base64"),
      validator_sha256: sha256(readFileSync("src/recommendation/input-validator.cjs", "utf8")),
      bundle_sha256: sha256(readFileSync(resolve(output, "index.mjs"), "utf8")),
      node_bundle_golden: "passed",
      bytes: artifact.length,
    },
    null,
    2,
  ) + "\n",
);
console.log(filename);
