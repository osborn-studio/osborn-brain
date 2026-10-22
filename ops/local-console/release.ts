import { mkdtempSync } from "node:fs";
import path from "node:path";
import pins from "../../config/local-curator-package.json";
import {
  bytes,
  directory,
  expectedDirectories,
  freeze,
  inspect,
  inventory,
  normal,
  privatePath,
  removeTree,
  renameFrozenDirectory,
  sha,
  write,
} from "./files.ts";
import dependencyPins from "./runtime-dependencies.json";

// Explicit runtime closure. Worker modules remain individual files so import.meta.url
// continues to refer to backup-control.ts after the development checkout is removed.
// Per-user sealing, key store, tombstones, erase and store migration (P3-c, spec 7.4).
const SECURITY_FILES = [
  "content-seal",
  "key-store",
  "ops-lock",
  "tombstone-log",
  "ledger-client",
  "surface-scan",
  "store-migration",
  "erase",
  "escrow-spool",
  "fence",
  "startup-guard",
  "paths",
  "seal-runtime",
].map((n) => `src/security/${n}.ts`);
export const PRODUCT_FILES = [
  "package.json",
  "bun.lock",
  "src/cli/brain-local-runtime.ts",
  // Operator budget migration CLI (ops/cloud/configure_machine.py --migrate-budget-file).
  "src/cli/brain-machine-budget.ts",
  "src/cli/brain-seal-migrate.ts",
  "src/cli/brain-erase.ts",
  "src/cli/brain-keys.ts",
  "src/cli/brain-watermark.ts",
  ...[
    "app.ts",
    "cli.ts",
    "files.ts",
    "generated.ts",
    "install.ts",
    "release.ts",
    "runtime-dependencies.json",
  ].map((n) => `ops/local-console/${n}`),
  ...[
    "api",
    "article-search",
    "artifacts",
    "backup-control",
    "backup",
    "client",
    "control",
    "curation",
    "deepseek-provider",
    "deepseek-egress",
    "health",
    "ima-source",
    "ima-inbox",
    "inbox-types",
    "instance-lock",
    "page",
    "pipeline",
    "provider",
    "quote-references",
    "reader",
    "reading-digest",
    "reading-plan",
    "reading-types",
    "runtime",
    "scoring",
    "source-quality",
    "server",
    "store",
  ].map((n) => `src/local-console/${n}.ts`),
  "src/capture/local-source.ts",
  "src/shadow-review/jev.ts",
  "src/shadow-review/queue.ts",
  "src/shadow-review/egress.ts",
  "src/shadow-review/pa-grant.ts",
  "src/shadow-review/pa-queue-binding.ts",
  ...["transport", "projection", "worker", "processor", "runner", "budget", "models", "owners"].map(
    (n) => `src/cloud-machine/${n}.ts`,
  ),
  "src/domain/canonical-identity.ts",
  "src/domain/event-ledger.ts",
  "src/security/provider-policy.ts",
  ...SECURITY_FILES,
  ...[
    "article-quality-rating.json",
    "event.schema.json",
    "local-backup-manifest.schema.json",
    "local-curation-artifact.schema.json",
    "local-curator-package.json",
    "local-provider-result.schema.json",
    "local-runtime.schema.json",
    "local-semantic-score.schema.json",
    "provider-policy.schema.json",
  ].map((n) => `config/${n}`),
].sort();
const PACKAGES: Record<string, string> = {
  ajv: "8.20.0",
  "fast-deep-equal": "3.1.3",
  "fast-uri": "3.1.3",
  "json-schema-traverse": "1.0.0",
  "require-from-string": "2.0.2",
};
interface Manifest {
  schema_version: 1;
  bun: "1.3.13";
  curator_digest: string;
  files: Record<string, string>;
}
function manifestId(m: Manifest) {
  return sha(JSON.stringify(m));
}
function allowed(key: string) {
  return (
    PRODUCT_FILES.includes(key) ||
    key === "curator-release/release.json" ||
    (key.startsWith("curator/") && Object.hasOwn(pins.files, key.slice(8))) ||
    Object.hasOwn(dependencyPins, key)
  );
}
export function validateRelease(root: string, id: string) {
  return validateInventory(root, id, false);
}
/** Existing frozen Curator dependencies may live in the immediately preceding release closure.
 * This does not authorize activating that release against the current database schema. */
export function validateInstalledDependencyRelease(root: string, id: string) {
  return validateInventory(root, id, true);
}
function validateInventory(root: string, id: string, installedDependency: boolean) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("invalid_release_id");
  privatePath(root, true);
  const m = JSON.parse(bytes(`${root}/release-manifest.json`).toString()) as Manifest;
  if (
    Object.keys(m).sort().join() !== "bun,curator_digest,files,schema_version" ||
    m.schema_version !== 1 ||
    m.bun !== "1.3.13" ||
    m.curator_digest !== pins.release_digest ||
    manifestId(m) !== id
  )
    throw new Error("release_manifest_mismatch");
  const expected = Object.keys(m.files).sort();
  const inboxFiles = ["ima-source", "ima-inbox", "inbox-types"].map(
    (name) => `src/local-console/${name}.ts`,
  );
  const precedingClosure =
    installedDependency && inboxFiles.every((file) => !Object.hasOwn(m.files, file));
  const precedingReadingDigest =
    installedDependency && !Object.hasOwn(m.files, "src/local-console/reading-digest.ts");
  const precedingSourceQuality =
    installedDependency && !Object.hasOwn(m.files, "src/local-console/source-quality.ts");
  const precedingQuotes =
    installedDependency && !Object.hasOwn(m.files, "src/local-console/quote-references.ts");
  const precedingArticleSearch =
    installedDependency && !Object.hasOwn(m.files, "src/local-console/article-search.ts");
  const readingFiles = ["reading-plan", "reading-types"].map(
    (name) => `src/local-console/${name}.ts`,
  );
  const precedingReading =
    installedDependency && readingFiles.every((file) => !Object.hasOwn(m.files, file));
  const providerFiles = ["deepseek-provider", "deepseek-egress"].map(
    (name) => `src/local-console/${name}.ts`,
  );
  const precedingProvider =
    installedDependency && providerFiles.every((file) => !Object.hasOwn(m.files, file));
  const precedingEgress =
    installedDependency &&
    Object.hasOwn(m.files, "src/local-console/deepseek-provider.ts") &&
    !Object.hasOwn(m.files, "src/local-console/deepseek-egress.ts");
  const precedingMachine =
    installedDependency &&
    PRODUCT_FILES.filter((f) => f.startsWith("src/cloud-machine/")).every(
      (f) => !Object.hasOwn(m.files, f),
    );
  const precedingBudget =
    installedDependency && !Object.hasOwn(m.files, "src/cloud-machine/budget.ts");
  // Releases before the model allow-list (knowledge loop item 10) have no models.ts.
  const precedingModels =
    installedDependency && !Object.hasOwn(m.files, "src/cloud-machine/models.ts");
  // Releases before multi-owner tenancy (P3-c) have no owners.ts.
  const precedingOwners =
    installedDependency && !Object.hasOwn(m.files, "src/cloud-machine/owners.ts");
  // Releases before per-user sealing have no src/security/content-seal.ts.
  const precedingSecurity =
    installedDependency && !Object.hasOwn(m.files, "src/security/content-seal.ts");
  const precedingBudgetCli =
    installedDependency && !Object.hasOwn(m.files, "src/cli/brain-machine-budget.ts");
  const precedingJevEgress =
    installedDependency && !Object.hasOwn(m.files, "src/shadow-review/egress.ts");
  const paShadowFiles = ["src/shadow-review/pa-grant.ts", "src/shadow-review/pa-queue-binding.ts"];
  const precedingPaShadow =
    installedDependency && paShadowFiles.every((f) => !Object.hasOwn(m.files, f));
  const shadowFiles = ["src/shadow-review/jev.ts", "src/shadow-review/queue.ts", ...paShadowFiles];
  const precedingShadow =
    installedDependency && shadowFiles.every((f) => !Object.hasOwn(m.files, f));
  const directories: string[] = [];
  if (
    inventory(root, false, directories).join() !==
      [...expected, "release-manifest.json"].sort().join() ||
    directories.sort().join() !== expectedDirectories(expected).join() ||
    expected.some((k) => !allowed(k))
  )
    throw new Error("release_inventory_mismatch");
  for (const dir of directories) privatePath(`${root}/${dir}`, true);
  for (const key of [
    ...PRODUCT_FILES.filter(
      (file) =>
        (!precedingShadow || !shadowFiles.includes(file)) &&
        (!precedingJevEgress || file !== "src/shadow-review/egress.ts") &&
        (!precedingPaShadow || !paShadowFiles.includes(file)) &&
        (!precedingClosure || !inboxFiles.includes(file)) &&
        (!precedingQuotes || file !== "src/local-console/quote-references.ts") &&
        (!precedingArticleSearch || file !== "src/local-console/article-search.ts") &&
        (!precedingSourceQuality || file !== "src/local-console/source-quality.ts") &&
        (!precedingReadingDigest || file !== "src/local-console/reading-digest.ts") &&
        (!precedingReading || !readingFiles.includes(file)) &&
        (!precedingProvider || !providerFiles.includes(file)) &&
        (!precedingMachine || !file.startsWith("src/cloud-machine/")) &&
        (!precedingBudget || file !== "src/cloud-machine/budget.ts") &&
        (!precedingModels || file !== "src/cloud-machine/models.ts") &&
        (!precedingOwners || file !== "src/cloud-machine/owners.ts") &&
        (!precedingSecurity || !SECURITY_FILES.includes(file)) &&
        (!precedingSecurity ||
          ![
            "src/cli/brain-seal-migrate.ts",
            "src/cli/brain-erase.ts",
            "src/cli/brain-keys.ts",
            "src/cli/brain-watermark.ts",
          ].includes(file)) &&
        (!precedingBudgetCli || file !== "src/cli/brain-machine-budget.ts") &&
        (!precedingEgress || file !== "src/local-console/deepseek-egress.ts"),
    ),
    ...Object.keys(dependencyPins),
    "curator-release/release.json",
    ...Object.keys(pins.files).map((k) => `curator/${k}`),
  ])
    if (!Object.hasOwn(m.files, key)) throw new Error("release_inventory_mismatch");
  for (const key of expected) {
    if (sha(bytes(`${root}/${key}`)) !== m.files[key]) throw new Error("release_hash_mismatch");
    const pin = key.startsWith("curator/")
      ? (pins.files as Record<string, string>)[key.slice(8)]
      : key === "curator-release/release.json"
        ? pins.release_manifest_sha256
        : undefined;
    const dependencyPin = (dependencyPins as Record<string, string>)[key];
    if (dependencyPin && m.files[key] !== dependencyPin)
      throw new Error("dependency_package_drift");
    if (pin && m.files[key] !== pin) throw new Error("curator_package_drift");
  }
  if (
    bytes(`${root}/config/local-curator-package.json`).toString().trim() !==
    JSON.stringify(pins, null, 2)
  ) {
    if (
      JSON.stringify(JSON.parse(bytes(`${root}/config/local-curator-package.json`).toString())) !==
      JSON.stringify(pins)
    )
      throw new Error("curator_package_drift");
  }
  for (const [name, version] of Object.entries(PACKAGES)) {
    const pkg = JSON.parse(bytes(`${root}/node_modules/${name}/package.json`).toString());
    if (pkg.name !== name || pkg.version !== version) throw new Error("package_version_mismatch");
  }
  return { id, manifest: m };
}
export interface BuildOptions {
  source: string;
  destination: string;
  curatorPackage: string;
  curatorManifest: string;
}
export async function buildRelease(o: BuildOptions) {
  if (Bun.version !== "1.3.13") throw new Error("dependency_version");
  for (const p of [o.source, o.destination, o.curatorPackage, o.curatorManifest]) normal(p);
  if (inspect(o.destination, true)) throw new Error("destination_exists");
  if (o.destination.startsWith(`${o.source}/`)) throw new Error("path_overlap");
  directory(path.dirname(o.destination));
  const stage = mkdtempSync(`${path.dirname(o.destination)}/.release-stage-`);
  try {
    const files: Record<string, string> = {};
    const copy = (source: string, key: string) => {
      const b = bytes(source, 16 * 1024 * 1024, key.startsWith("node_modules/"));
      write(`${stage}/${key}`, b);
      files[key] = sha(b);
    };
    for (const key of PRODUCT_FILES) copy(`${o.source}/${key}`, key);
    for (const key of Object.keys(dependencyPins)) copy(`${o.source}/${key}`, key);
    for (const key of Object.keys(pins.files)) copy(`${o.curatorPackage}/${key}`, `curator/${key}`);
    copy(o.curatorManifest, "curator-release/release.json");
    const sorted = Object.fromEntries(
      Object.entries(files).sort(([a], [b]) => a.localeCompare(b, "en")),
    );
    const manifest: Manifest = {
      schema_version: 1,
      bun: "1.3.13",
      curator_digest: pins.release_digest,
      files: sorted,
    };
    const id = manifestId(manifest);
    write(`${stage}/release-manifest.json`, JSON.stringify(manifest));
    validateRelease(stage, id);
    freeze(stage);
    renameFrozenDirectory(stage, o.destination);
    return { root: o.destination, id };
  } finally {
    removeTree(stage);
  }
}
export function copyRelease(source: string, destination: string, id: string) {
  validateRelease(source, id);
  directory(destination);
  for (const key of inventory(source)) write(`${destination}/${key}`, bytes(`${source}/${key}`));
  validateRelease(destination, id);
  freeze(destination);
}
export function verifyFrozen(root: string) {
  for (const key of ["", ...inventory(root)]) {
    const s = inspect(key ? `${root}/${key}` : root);
    if (!s || s.mode & 0o222 || s.uid !== process.getuid?.()) throw new Error("release_not_frozen");
  }
  // inventory checks symlinks; visit intermediate directories as well.
  for (const key of inventory(root)) {
    let parent = path.dirname(`${root}/${key}`);
    while (parent.startsWith(root)) {
      if ((inspect(parent)?.mode ?? 0o222) & 0o222) throw new Error("release_not_frozen");
      if (parent === root) break;
      parent = path.dirname(parent);
    }
  }
}
