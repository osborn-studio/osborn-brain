import {
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import artifactSchema from "../../config/local-curation-artifact.schema.json" with { type: "json" };
import { hashBytes, type SourceSnapshot, verifySnapshot } from "../capture/local-source.ts";
import { activeSeal, isSealedFile, SealError } from "../security/content-seal.ts";
import {
  type Coverage,
  CURATOR_PACKAGE,
  type CuratorResult,
  type CuratorSource,
  checkCoverage,
  locateQuotes,
  overlaps,
  privateRoot,
  type QuoteMapping,
  readSafe,
  safePath,
  stableJson,
  syncDirectory,
  validateCuratorResult,
} from "./curation.ts";
import { type ProviderEnvelope, validateProviderEnvelope } from "./provider.ts";
import {
  buildQuoteCatalog,
  CURATOR_WIRE_SCHEMA,
  isReferenceResult,
  type QuoteResolution,
  resolveQuoteReferences,
  validateResolvedReferences,
} from "./quote-references.ts";

export interface BrainArtifact {
  schema_version: 1 | 2;
  artifact_id: string;
  canonical_id: string;
  version_id: string;
  raw_sha256: string;
  byte_length: number;
  curator_source: CuratorSource;
  package: typeof CURATOR_PACKAGE;
  provider_envelope: ProviderEnvelope;
  provider_envelope_hash: string;
  curator_result: CuratorResult;
  quote_mappings: QuoteMapping[];
  quote_resolution?: QuoteResolution;
  source_completeness: SourceSnapshot["source_completeness"];
  processing_coverage: Coverage;
  semantic_support: "unchecked";
  character_offset_unit: "unicode_code_point";
  limitations: string[];
}
export interface ArtifactInput {
  canonical_id: string;
  version_id: string;
  snapshotRoot: string;
  snapshot: SourceSnapshot;
  providerEnvelope: unknown;
  processing_coverage?: Coverage;
}
const validateSchema = new Ajv({ strict: true, allErrors: true }).compile<BrainArtifact>(
  artifactSchema,
);
const ARTIFACT_LIMIT = 16 * 1024 * 1024;
/** A sealed payload is the plaintext plus header, nonce and tag; the plaintext limit stays ARTIFACT_LIMIT. */
const SEAL_OVERHEAD = 4096;
function identity(a: Omit<BrainArtifact, "artifact_id"> | BrainArtifact): string {
  // Input/config identity deliberately excludes result bytes and volatile run metadata:
  // a different result for this identity must conflict, never silently supersede it.
  return `art_${hashBytes(stableJson({ canonical_id: a.canonical_id, version_id: a.version_id, raw_sha256: a.raw_sha256, release_digest: a.package.release_digest, input_hash: a.provider_envelope.input_hash, schema_version: a.schema_version }))}`;
}
function limitations(
  a: Pick<
    BrainArtifact,
    "source_completeness" | "processing_coverage" | "curator_result" | "quote_mappings"
  >,
): string[] {
  const result = [
    "Exact quotation location does not establish semantic support or external factual truth.",
  ];
  if (a.source_completeness !== "complete")
    result.push(`Source completeness: ${a.source_completeness}.`);
  if (a.processing_coverage === "unknown") result.push("Processing coverage is unknown.");
  else if (a.processing_coverage < 1)
    result.push("Only part of the available source was processed.");
  if (!a.curator_result.claims.length)
    result.push("No claims; consult the review queue for the evidence gap.");
  if (a.quote_mappings.some((q) => q.quote_status === "ambiguous"))
    result.push("Repeated quotations retain all candidate locations.");
  return result;
}
/** Revalidate untrusted stored JSON, including identity and cross-field bindings. */
export function validateArtifact(value: unknown): BrainArtifact {
  if (!validateSchema(value)) throw new Error("invalid_schema");
  const provider = validateProviderEnvelope(value.provider_envelope, CURATOR_WIRE_SCHEMA);
  if (provider.status !== "succeeded" || provider.operation !== "curate")
    throw new Error("invalid_provider");
  const result = validateCuratorResult(value.curator_result);
  if (
    identity(value) !== value.artifact_id ||
    value.provider_envelope_hash !== hashBytes(stableJson(provider)) ||
    stableJson(value.curator_source) !== stableJson(result.source) ||
    result.source.content_hash !== value.raw_sha256 ||
    result.source.filename !== `${value.raw_sha256}.md`
  )
    throw new Error("evidence_mismatch");
  if (value.schema_version === 2) {
    if (!value.quote_resolution) throw new Error("evidence_mismatch");
    validateResolvedReferences(provider.output, result, value.quote_resolution);
  } else if (value.quote_resolution || stableJson(provider.output) !== stableJson(result)) {
    throw new Error("evidence_mismatch");
  }
  if (
    (result.provider !== "unknown" && result.provider !== provider.provider) ||
    (result.model !== "unknown" && !provider.actual_models.includes(result.model))
  )
    throw new Error("invalid_provider_identity");
  if (value.quote_mappings.length !== result.claims.length) throw new Error("evidence_mismatch");
  for (const [index, mapping] of value.quote_mappings.entries()) {
    const claim = result.claims[index];
    if (
      !claim ||
      mapping.claim_index !== index ||
      mapping.version_id !== value.version_id ||
      mapping.quote_hash !== hashBytes(claim.quote) ||
      mapping.quote_status !==
        (mapping.locations.length === 0
          ? "missing"
          : mapping.locations.length === 1
            ? "located"
            : "ambiguous") ||
      mapping.quote_status === "missing"
    )
      throw new Error("evidence_mismatch");
    let previous = -1;
    for (const location of mapping.locations) {
      if (
        location.character_start <= previous ||
        location.character_end - location.character_start !== [...claim.quote].length ||
        location.byte_end - location.byte_start !== Buffer.byteLength(claim.quote) ||
        location.byte_end > value.byte_length ||
        location.character_start > location.byte_start ||
        location.line_end < location.line_start
      )
        throw new Error("evidence_mismatch");
      previous = location.character_start;
    }
    if (value.quote_resolution) {
      const resolved = value.quote_resolution.claims[index];
      if (
        !resolved ||
        !mapping.locations.some(
          (location) =>
            location.byte_start === resolved.byte_start && location.byte_end === resolved.byte_end,
        )
      )
        throw new Error("evidence_mismatch");
    }
  }
  if (stableJson(value.limitations) !== stableJson(limitations(value)))
    throw new Error("invalid_limitations");
  return value;
}
/** A valid artifact is a verified local result, never a Store/job success receipt. */
export function buildArtifact(input: ArtifactInput): BrainArtifact {
  privateRoot(input.snapshotRoot);
  safePath(input.snapshot.raw_path);
  safePath(path.join(path.dirname(input.snapshot.raw_path), "manifest.json"));
  const bytes = verifySnapshot(input.snapshotRoot, input.snapshot);
  if (input.snapshot.utf8 !== "valid") throw new Error("invalid_source");
  const provider = validateProviderEnvelope(
    JSON.parse(stableJson(input.providerEnvelope)),
    CURATOR_WIRE_SCHEMA,
  );
  if (provider.status !== "succeeded" || provider.operation !== "curate")
    throw new Error("invalid_provider");
  const resolved = isReferenceResult(provider.output)
    ? resolveQuoteReferences(provider.output, buildQuoteCatalog(bytes, input.snapshot.source_key))
    : null;
  const result = resolved?.result ?? validateCuratorResult(provider.output);
  const coverage = input.processing_coverage ?? "unknown";
  checkCoverage(coverage);
  const data = {
    schema_version: (resolved ? 2 : 1) as 1 | 2,
    canonical_id: input.canonical_id,
    version_id: input.version_id,
    raw_sha256: input.snapshot.raw_sha256,
    byte_length: bytes.length,
    curator_source: result.source,
    package: CURATOR_PACKAGE,
    provider_envelope: provider,
    provider_envelope_hash: hashBytes(stableJson(provider)),
    curator_result: result,
    ...(resolved ? { quote_resolution: resolved.resolution } : {}),
    quote_mappings: locateQuotes(
      bytes,
      result.claims.map((claim) => claim.quote),
      input.version_id,
      input.snapshot.source_key,
    ),
    source_completeness: input.snapshot.source_completeness,
    processing_coverage: coverage,
    semantic_support: "unchecked" as const,
    character_offset_unit: "unicode_code_point" as const,
    limitations: [] as string[],
  };
  data.limitations = limitations(data);
  return validateArtifact({ ...data, artifact_id: identity(data) });
}
interface ArtifactManifest {
  schema_version: 1;
  artifact_id: string;
  path: "artifact.json";
  sha256: string;
  byte_length: number;
}
export interface ArtifactStoreOptions {
  artifactRoot: string;
  sourceRoots: readonly string[];
  /** The tenant a version belongs to, when its artifacts must be sealed (spec 7.4). */
  userOf?: (versionId: string) => string | null;
}
/** Context binding a sealed artifact file to its identity. */
export const artifactSealContext = (id: string) => ({ table: "file:artifact", row_id: id });
/** The plaintext of a stored artifact payload (sealed or legacy plaintext). */
function openPayload(id: string, stored: Buffer): Buffer {
  if (!isSealedFile(stored)) return stored;
  const seal = activeSeal();
  if (!seal) throw new SealError("seal_key_unavailable");
  return seal.openFile(artifactSealContext(id), stored);
}
export type ArtifactCheckpoint = (
  point: "after_staging" | "after_payload" | "after_manifest",
) => void;
export class ArtifactStore {
  readonly #options: ArtifactStoreOptions;
  constructor(options: ArtifactStoreOptions) {
    this.#options = { ...options, sourceRoots: [...options.sourceRoots] };
    this.#check();
  }
  #check() {
    privateRoot(this.#options.artifactRoot);
    for (const source of this.#options.sourceRoots) {
      safePath(source);
      if (overlaps(source, this.#options.artifactRoot)) throw new Error("source_runtime_overlap");
    }
  }
  #directory(id: string) {
    this.#check();
    if (!/^art_[a-f0-9]{64}$/.test(id)) throw new Error("invalid_artifact_id");
    return path.join(this.#options.artifactRoot, id);
  }
  read(id: string): BrainArtifact {
    const directory = this.#directory(id);
    privateRoot(directory);
    const manifest = JSON.parse(
      readSafe(path.join(directory, "manifest.json"), 4096).toString("utf8"),
    ) as ArtifactManifest;
    if (
      stableJson(Object.keys(manifest).sort()) !==
        stableJson(["schema_version", "artifact_id", "path", "sha256", "byte_length"].sort()) ||
      manifest.schema_version !== 1 ||
      manifest.artifact_id !== id ||
      manifest.path !== "artifact.json" ||
      !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
      !Number.isSafeInteger(manifest.byte_length) ||
      manifest.byte_length < 1 ||
      manifest.byte_length > ARTIFACT_LIMIT
    )
      throw new Error("invalid_manifest");
    const bytes = openPayload(
      id,
      readSafe(path.join(directory, "artifact.json"), ARTIFACT_LIMIT + SEAL_OVERHEAD),
    );
    if (bytes.length !== manifest.byte_length || hashBytes(bytes) !== manifest.sha256)
      throw new Error("artifact_hash_mismatch");
    const artifact = validateArtifact(JSON.parse(bytes.toString("utf8")));
    if (artifact.artifact_id !== id || !bytes.equals(Buffer.from(stableJson(artifact))))
      throw new Error("invalid_manifest");
    return artifact;
  }
  /** Pending and corrupt artifacts are never surfaced as readable results. */
  list(): string[] {
    this.#check();
    return readdirSync(this.#options.artifactRoot)
      .sort()
      .filter((id) => {
        try {
          this.read(id);
          return true;
        } catch {
          return false;
        }
      });
  }
  publish(
    value: unknown,
    checkpoint?: ArtifactCheckpoint,
  ): { status: "created" | "existing"; artifact_id: string } {
    const artifact = validateArtifact(JSON.parse(stableJson(value)));
    const bytes = Buffer.from(stableJson(artifact));
    if (bytes.length > ARTIFACT_LIMIT) throw new Error("output_limit");
    // With sealing active a tenant's artifact is stored encrypted; identity and hashes stay plaintext.
    const owner = this.#options.userOf?.(artifact.version_id) ?? null;
    const seal = activeSeal();
    const stored =
      owner && seal
        ? seal.sealFile(artifactSealContext(artifact.artifact_id), owner, bytes)
        : bytes;
    const sameStored = (existing: Buffer) =>
      isSealedFile(existing) || isSealedFile(stored)
        ? openPayload(artifact.artifact_id, existing).equals(bytes)
        : existing.equals(stored);
    const directory = this.#directory(artifact.artifact_id);
    try {
      mkdirSync(directory, { mode: 0o700 });
      syncDirectory(this.#options.artifactRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    privateRoot(directory);
    const lockPath = path.join(directory, ".lock");
    let lock: number;
    try {
      lock = openSync(
        lockPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("output_conflict");
      throw error;
    }
    try {
      writeFileSync(lock, stableJson({ pid: process.pid, instance: crypto.randomUUID() }));
      fsyncSync(lock);
      syncDirectory(directory);
      const manifestPath = path.join(directory, "manifest.json");
      try {
        lstatSync(manifestPath);
        const existing = this.read(artifact.artifact_id);
        if (stableJson(existing) !== bytes.toString("utf8")) throw new Error("output_conflict");
        return { status: "existing", artifact_id: artifact.artifact_id };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const nonce = crypto.randomUUID();
      const stagedPayload = path.join(directory, `.pending-${nonce}.json`);
      const stagedManifest = path.join(directory, `.pending-${nonce}.manifest`);
      const manifest: ArtifactManifest = {
        schema_version: 1,
        artifact_id: artifact.artifact_id,
        path: "artifact.json",
        sha256: hashBytes(bytes),
        byte_length: bytes.length,
      };
      for (const [file, content] of [
        [stagedPayload, stored],
        [stagedManifest, Buffer.from(stableJson(manifest))],
      ] as const) {
        const fd = openSync(
          file,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        try {
          writeFileSync(fd, content);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      }
      syncDirectory(directory);
      checkpoint?.("after_staging");
      const publish = (staged: string, target: string, same: (existing: Buffer) => boolean) => {
        safePath(directory);
        try {
          linkSync(staged, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          if (!same(readSafe(target, ARTIFACT_LIMIT + SEAL_OVERHEAD)))
            throw new Error("output_conflict");
        }
        syncDirectory(directory);
      };
      publish(stagedPayload, path.join(directory, "artifact.json"), sameStored);
      checkpoint?.("after_payload");
      const manifestBytes = Buffer.from(stableJson(manifest));
      publish(stagedManifest, manifestPath, (existing) => existing.equals(manifestBytes));
      checkpoint?.("after_manifest");
      this.read(artifact.artifact_id);
      unlinkSync(stagedPayload);
      unlinkSync(stagedManifest);
      syncDirectory(directory);
      return { status: "created", artifact_id: artifact.artifact_id };
    } finally {
      closeSync(lock);
      unlinkSync(lockPath);
      syncDirectory(directory);
    }
  }
}
