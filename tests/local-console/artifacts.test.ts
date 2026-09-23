import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { hashBytes, snapshotLocalSource } from "../../src/capture/local-source.ts";
import { ArtifactStore, buildArtifact } from "../../src/local-console/artifacts.ts";
import { readSafe, safePath, stableJson } from "../../src/local-console/curation.ts";
import { buildQuoteCatalog } from "../../src/local-console/quote-references.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("publication hard-link aliases preserve strict path and symlink checks", () => {
  const root = temporaryDirectory("brain-artifact-path-");
  roots.push(root);
  const staged = path.join(root, ".pending.json");
  const published = path.join(root, "artifact.json");
  writeFileSync(staged, "synthetic hard-link payload", { mode: 0o600 });
  linkSync(staged, published);
  const otherDirectory = path.join(root, "other");
  mkdirSync(otherDirectory, { mode: 0o700 });
  const crossDirectory = path.join(otherDirectory, "artifact.json");
  linkSync(staged, crossDirectory);
  const otherFile = path.join(root, "different.json");
  writeFileSync(otherFile, "different inode");
  const symbolic = path.join(root, "symbolic.json");
  symlinkSync(staged, symbolic);
  const symbolicParent = path.join(root, "symbolic-parent");
  symlinkSync(otherDirectory, symbolicParent);

  // Deterministically exercise the observed macOS/Bun alternate hard-link
  // result. All inode, directory-entry and symlink checks use the real FS.
  const nativeRealpath = fs.realpathSync;
  const resolutions = new Map<string, string>([[published, staged]]);
  const resolver = spyOn(fs, "realpathSync").mockImplementation(
    ((file: Parameters<typeof fs.realpathSync>[0]) =>
      resolutions.get(String(file)) ?? nativeRealpath(file)) as typeof fs.realpathSync,
  );
  try {
    expect(() => safePath(published)).not.toThrow();
    expect(readSafe(published).toString()).toBe("synthetic hard-link payload");
    expect(() => safePath(symbolic)).toThrow("unsafe_symlink");
    expect(() => safePath(path.join(symbolicParent, "artifact.json"))).toThrow("unsafe_symlink");

    resolutions.set(published, crossDirectory);
    expect(() => safePath(published)).toThrow("unsafe_path");
    resolutions.set(published, otherFile);
    expect(() => safePath(published)).toThrow("unsafe_path");
    resolutions.set(published, symbolic);
    expect(() => safePath(published)).toThrow("unsafe_path");

    resolutions.set(published, staged);
    resolutions.set(root, otherDirectory);
    expect(() => safePath(published)).toThrow("unsafe_path");
    resolutions.delete(root);

    const caseAlias = path.join(root, "ARTIFACT.json");
    resolutions.set(caseAlias, staged);
    expect(() => safePath(caseAlias)).toThrow();
    resolutions.set(otherFile, staged);
    expect(() => safePath(otherFile)).toThrow("unsafe_path");
  } finally {
    resolver.mockRestore();
  }
});

async function fixture() {
  const root = temporaryDirectory("brain-artifact-");
  roots.push(root);
  for (const name of ["sources", "snapshots", "artifacts"])
    mkdirSync(path.join(root, name), { mode: 0o700 });
  const locator = path.join(root, "sources", "synthetic.md");
  const bytes = Buffer.from("# Synthetic\n😀证据\n证据\n");
  writeFileSync(locator, bytes);
  const snapshotRoot = path.join(root, "snapshots");
  const snapshot = await snapshotLocalSource({
    locator,
    allowlist: [path.dirname(locator)],
    sourceKey: "fixture",
    snapshots: snapshotRoot,
    sourceCompleteness: "partial",
  });
  const source = {
    source_id: hashBytes("synthetic-private-markdown-path"),
    content_hash: snapshot.raw_sha256,
    filename: `${snapshot.raw_sha256}.md`,
  };
  const result = {
    schema_version: 1,
    skill_version: "0.8.0-osborn.2",
    source,
    provider: "unknown",
    model: "unknown",
    kind: "article",
    summary: "Synthetic claim",
    relevance: "unknown",
    claims: [{ claim: "The source says this", quote: "证据", epistemic_type: "source_claim" }],
    topics: [],
    projects: [],
    entities: [],
    concept_candidates: [],
    next_actions: [],
    related_notes: [],
    review_queue: [],
  };
  // Synthetic Provider envelope, never a claimed live model receipt.
  const provider = {
    schema_version: 1,
    operation: "curate",
    run_id: "run_synthetic",
    trace_id: "trc_synthetic",
    input_hash: hashBytes("synthetic prompt"),
    provider: "claude-cli",
    requested_model: "synthetic",
    actual_models: ["unknown"],
    started_at: "2026-09-06T00:00:00.000Z",
    finished_at: "2026-09-06T00:00:00.000Z",
    status: "succeeded",
    output: result,
    usage: null,
    cost_usd: null,
    cost_basis: "unknown",
    error_class: null,
    raw_receipt_hash: hashBytes("synthetic fixture receipt"),
  };
  const input = {
    canonical_id: "cnt_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    version_id: "ver_01234567-89ab-4cde-8fab-0123456789ab",
    snapshotRoot,
    snapshot,
    providerEnvelope: provider,
    processing_coverage: 1 as const,
  };
  const artifact = buildArtifact(input);
  const store = new ArtifactStore({
    artifactRoot: path.join(root, "artifacts"),
    sourceRoots: [path.dirname(locator), snapshotRoot],
  });
  return { root, bytes, input, artifact, store };
}
test("strict Brain envelope retains provenance, partial source, all offsets and unchecked semantics", async () => {
  const f = await fixture();
  expect(f.artifact.source_completeness).toBe("partial");
  expect(f.artifact.processing_coverage).toBe(1);
  expect(f.artifact.quote_mappings[0]?.locations).toHaveLength(2);
  expect(f.artifact.semantic_support).toBe("unchecked");
  expect(f.artifact.provider_envelope_hash).toBe(hashBytes(stableJson(f.input.providerEnvelope)));
  expect(f.artifact.curator_source).toEqual(f.input.providerEnvelope.output.source);
  expect(() => buildArtifact({ ...f.input, processing_coverage: 2 })).toThrow("invalid_schema");
  expect(() =>
    buildArtifact({
      ...f.input,
      providerEnvelope: { ...f.input.providerEnvelope, operation: "score" },
    }),
  ).toThrow();
  expect(readFileSync(f.input.snapshot.raw_path)).toEqual(f.bytes);
});
test("DeepSeek artifact preserves provider identity through publish and read", async () => {
  const f = await fixture();
  const artifact = buildArtifact({
    ...f.input,
    providerEnvelope: {
      ...f.input.providerEnvelope,
      provider: "deepseek-api",
      requested_model: "deepseek-flash",
      actual_models: ["deepseek-flash"],
    },
  });
  expect(f.store.publish(artifact).status).toBe("created");
  expect(f.store.read(artifact.artifact_id).provider_envelope.provider).toBe("deepseek-api");
  expect(f.store.read(artifact.artifact_id).semantic_support).toBe("unchecked");
});
test("reference artifact retains wire output, resolves a source span and rejects mapping or wire tampering", async () => {
  const f = await fixture();
  const catalog = buildQuoteCatalog(f.bytes, f.input.snapshot.source_key);
  const span = catalog.spans.find((s) => s.quote.includes("😀"));
  if (!span) throw new Error("missing_fixture");
  const output = {
    ...f.input.providerEnvelope.output,
    schema_version: 2,
    claims: [{ claim: "Source statement", quote_ref: span.ref, epistemic_type: "source_claim" }],
  };
  const provider = { ...f.input.providerEnvelope, output };
  const artifact = buildArtifact({ ...f.input, providerEnvelope: provider });
  expect(artifact.schema_version).toBe(2);
  expect(artifact.provider_envelope.output).toEqual(output);
  expect(artifact.provider_envelope_hash).toBe(hashBytes(stableJson(provider)));
  expect(artifact.curator_result.claims[0]?.quote).toBe(span.quote);
  expect(artifact.quote_resolution?.catalog_sha256).toBe(catalog.catalog_sha256);
  expect(artifact.semantic_support).toBe("unchecked");
  expect(f.store.publish(artifact).status).toBe("created");
  expect(f.store.read(artifact.artifact_id)).toEqual(artifact);
  for (const mutate of [
    (a: typeof artifact) => {
      a.curator_result.claims[0]!.quote = "invented";
    },
    (a: typeof artifact) => {
      a.schema_version = 1;
    },
    (a: typeof artifact) => {
      delete a.quote_resolution;
    },
    (a: typeof artifact) => {
      a.curator_result.summary = "unrecorded change";
    },
  ]) {
    const changed = structuredClone(artifact);
    mutate(changed);
    expect(() => f.store.publish(changed)).toThrow();
  }
  expect(() =>
    buildArtifact({
      ...f.input,
      providerEnvelope: {
        ...provider,
        output: { ...output, claims: [{ ...output.claims[0], quote_ref: "e999999" }] },
      },
    }),
  ).toThrow("evidence_mismatch");
  expect(f.artifact.schema_version).toBe(1);
  expect(f.store.publish(f.artifact).status).toBe("created");
});
test("create-only atomic artifact publication and identical/different replay", async () => {
  const f = await fixture();
  expect(f.store.publish(f.artifact).status).toBe("created");
  expect(f.store.publish(JSON.parse(stableJson(f.artifact))).status).toBe("existing");
  expect(f.store.read(f.artifact.artifact_id)).toEqual(f.artifact);
  const changed = buildArtifact({ ...f.input, processing_coverage: 0.5 });
  expect(changed.artifact_id).toBe(f.artifact.artifact_id);
  expect(() => f.store.publish(changed)).toThrow("output_conflict");
  expect(f.store.read(f.artifact.artifact_id)).toEqual(f.artifact);
});
test("interrupted staging and payload publication are invisible, recoverable only by identical replay", async () => {
  for (const point of ["after_staging", "after_payload"] as const) {
    const f = await fixture();
    expect(() =>
      f.store.publish(f.artifact, (p) => {
        if (p === point) throw new Error("interrupted");
      }),
    ).toThrow("interrupted");
    expect(() => f.store.read(f.artifact.artifact_id)).toThrow();
    expect(f.store.list()).toEqual([]);
    expect(f.store.publish(f.artifact).status).toBe("created");
    expect(f.store.read(f.artifact.artifact_id)).toEqual(f.artifact);
  }
});
test("locks, traversal, symlink payloads and corrupt manifests fail closed", async () => {
  const f = await fixture();
  const directory = path.join(f.root, "artifacts", f.artifact.artifact_id);
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(path.join(directory, ".lock"), "unverified writer");
  expect(() => f.store.publish(f.artifact)).toThrow("output_conflict");
  rmSync(path.join(directory, ".lock"));
  for (const id of ["../sources", ".pending-x", `${f.artifact.artifact_id}/../x`])
    expect(() => f.store.read(id)).toThrow();
  symlinkSync(f.input.snapshot.raw_path, path.join(directory, "artifact.json"));
  expect(() => f.store.publish(f.artifact)).toThrow();
  rmSync(path.join(directory, "artifact.json"));
  f.store.publish(f.artifact);
  const manifest = path.join(directory, "manifest.json");
  const original = readFileSync(manifest);
  const data = JSON.parse(original.toString());
  writeFileSync(manifest, JSON.stringify({ ...data, path: "../../sources/synthetic.md" }));
  expect(() => f.store.read(f.artifact.artifact_id)).toThrow();
  writeFileSync(manifest, original);
  writeFileSync(path.join(directory, "artifact.json"), "{}");
  expect(() => f.store.read(f.artifact.artifact_id)).toThrow();
  expect(readFileSync(f.input.snapshot.raw_path)).toEqual(f.bytes);
  expect(readdirSync(path.join(f.root, "sources"))).toEqual(["synthetic.md"]);
});
test("schema and provenance tampering never publish an artifact", async () => {
  const f = await fixture();
  for (const change of [
    { extra: true },
    { semantic_support: "supported" },
    { provider_envelope_hash: "a".repeat(64) },
    { source_completeness: "full" },
    { quote_mappings: [] },
    { package: { version: "latest" } },
  ])
    expect(() => f.store.publish({ ...f.artifact, ...change })).toThrow();
});

test("publication interrupted after manifest is durably readable and replay is existing", async () => {
  const f = await fixture();
  expect(() =>
    f.store.publish(f.artifact, (point) => {
      if (point === "after_manifest") throw new Error("interrupted");
    }),
  ).toThrow("interrupted");
  expect(f.store.read(f.artifact.artifact_id)).toEqual(f.artifact);
  expect(f.store.publish(f.artifact).status).toBe("existing");
});

test("empty claims keep evidence gaps; missing quotes and invented execution identity are rejected", async () => {
  const f = await fixture();
  const output = f.input.providerEnvelope.output;
  const withOutput = (changed: unknown) => ({
    ...f.input,
    providerEnvelope: { ...f.input.providerEnvelope, output: changed },
  });
  const empty = buildArtifact(
    withOutput({
      ...output,
      claims: [],
      review_queue: ["Synthetic source has insufficient evidence"],
    }),
  );
  expect(empty.quote_mappings).toEqual([]);
  expect(empty.limitations.join(" ")).toContain("No claims");
  for (const changed of [
    { ...output, claims: [] },
    { ...output, model: "invented-model" },
    { ...output, source: { ...output.source, content_hash: "a".repeat(64) } },
    { ...output, claims: [{ claim: "x", quote: "absent", epistemic_type: "source_claim" }] },
  ])
    expect(() => buildArtifact(withOutput(changed))).toThrow();
});
