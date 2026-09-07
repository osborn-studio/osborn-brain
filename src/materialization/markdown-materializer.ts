import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  checksumCanonicalRegistry,
  normalizeCanonicalRegistry,
} from "../domain/canonical-events.ts";
import {
  type CanonicalId,
  type CanonicalObject,
  type CanonicalRegistry,
  parseCanonicalId,
  validateCanonicalRegistry,
} from "../domain/canonical-identity.ts";
import { parseEventId, type Sha256Checksum } from "../domain/event-ledger.ts";
import {
  evaluateIngestPolicy,
  type ProviderPolicy,
  type Sensitivity,
  validateContentPolicy,
} from "../security/provider-policy.ts";

export type CanonicalContentType =
  | "company"
  | "daily"
  | "decision"
  | "evidence"
  | "person"
  | "source"
  | "thesis"
  | "verbatim";
export type ContentMaturity = "developing" | "evergreen" | "mature" | "seed";
export type ReviewState = "approved" | "needs_review" | "not_reviewed" | "rejected";
export type ContentConfidence = "high" | "low" | "medium";
export type ProvenanceChannel =
  | "calendar"
  | "clipper"
  | "email"
  | "manual"
  | "session"
  | "telegram"
  | "voice"
  | "wechat";

export interface ContentProvenance {
  readonly sourceEventId: string;
  readonly channel: ProvenanceChannel;
  readonly sourceUrl: string;
  readonly capturedAt: string;
}

export interface CanonicalContentSnapshot {
  readonly canonicalId: CanonicalId;
  readonly objectType: CanonicalContentType;
  readonly title: string;
  readonly maturity: ContentMaturity;
  readonly reviewState: ReviewState;
  readonly confidence: ContentConfidence;
  readonly sensitivity: Sensitivity;
  readonly providerPolicy: ProviderPolicy;
  readonly effectiveDate?: string;
  readonly createdAt: string;
  readonly provenance: readonly ContentProvenance[];
  readonly related: readonly string[];
  readonly body: string;
}

export interface MaterializedFile {
  readonly canonical_id: CanonicalId;
  readonly kind: "active" | "tombstone";
  readonly path: string;
  readonly checksum: Sha256Checksum;
}

export interface MaterializationManifest {
  readonly manifest_version: 1;
  readonly source_event_offset: number;
  readonly registry_checksum: Sha256Checksum;
  readonly files: readonly MaterializedFile[];
}

export interface MaterializeCanonicalMarkdownOptions {
  readonly outputRoot: string;
  readonly rawSourceRoots: readonly string[];
  readonly registry: CanonicalRegistry;
  readonly contents: readonly CanonicalContentSnapshot[];
  readonly sourceEventOffset: number;
  readonly sensitiveSourcesEnabled: boolean;
}

export type MarkdownMaterializerErrorCode =
  | "content_identity_mismatch"
  | "content_policy_blocked"
  | "invalid_content"
  | "invalid_manifest"
  | "invalid_output_root"
  | "secret_like_content"
  | "source_output_overlap"
  | "unowned_output_collision"
  | "unsafe_output_path";

export class MarkdownMaterializerError extends Error {
  constructor(
    readonly code: MarkdownMaterializerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MarkdownMaterializerError";
  }
}

interface DesiredFile extends MaterializedFile {
  readonly content: string;
}

const manifestFileName = ".osborn-materialization-manifest.json";
const checksumPattern = /^sha256:[0-9a-f]{64}$/;
const contentTypes = new Set<CanonicalContentType>([
  "company",
  "daily",
  "decision",
  "evidence",
  "person",
  "source",
  "thesis",
  "verbatim",
]);
const maturities = new Set<ContentMaturity>(["developing", "evergreen", "mature", "seed"]);
const reviewStates = new Set<ReviewState>(["approved", "needs_review", "not_reviewed", "rejected"]);
const confidences = new Set<ContentConfidence>(["high", "low", "medium"]);
const provenanceChannels = new Set<ProvenanceChannel>([
  "calendar",
  "clipper",
  "email",
  "manual",
  "session",
  "telegram",
  "voice",
  "wechat",
]);
const secretPatterns = [
  /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/i,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:api[_-]?key|password|secret|token)\s*[:=]\s*["']?[A-Za-z0-9+/_=-]{12,}/i,
] as const;

export function containsSecretLikeContent(value: string): boolean {
  return secretPatterns.some((pattern) => pattern.test(value));
}

export function renderCanonicalMarkdown(
  object: CanonicalObject,
  snapshot: CanonicalContentSnapshot,
): string {
  validateContentForObject(object, snapshot, { sensitiveSourcesEnabled: true });
  if (object.lifecycle !== "active") {
    throw new MarkdownMaterializerError(
      "invalid_content",
      "Canonical content Markdown can only be rendered for an active object.",
    );
  }

  const provenance = [...snapshot.provenance].sort((left, right) =>
    compareText(
      `${left.capturedAt}\u0000${left.sourceEventId}`,
      `${right.capturedAt}\u0000${right.sourceEventId}`,
    ),
  );
  const lines = [
    "---",
    "schema_version: osborn-core-v1",
    `canonical_id: ${yamlString(object.canonicalId)}`,
    `type: ${yamlString(snapshot.objectType)}`,
    `title: ${yamlString(snapshot.title)}`,
    `maturity: ${yamlString(snapshot.maturity)}`,
    'lifecycle: "active"',
    `review_state: ${yamlString(snapshot.reviewState)}`,
    `confidence: ${yamlString(snapshot.confidence)}`,
    `sensitivity: ${yamlString(snapshot.sensitivity)}`,
    `provider_policy: ${yamlString(snapshot.providerPolicy)}`,
  ];
  if (snapshot.effectiveDate !== undefined) {
    lines.push(`effective_date: ${yamlString(snapshot.effectiveDate)}`);
  }
  lines.push(
    `created: ${yamlString(snapshot.createdAt)}`,
    `updated: ${yamlString(object.updatedAt)}`,
    "provenance:",
  );
  for (const source of provenance) {
    lines.push(
      `  - source_event_id: ${yamlString(source.sourceEventId)}`,
      `    channel: ${yamlString(source.channel)}`,
      `    source_url: ${yamlString(source.sourceUrl)}`,
      `    captured_at: ${yamlString(source.capturedAt)}`,
    );
  }
  appendStringArray(lines, "related", [...snapshot.related].sort(compareText));
  appendStringArray(lines, "derived_from", [...object.derivedFrom].sort(compareText));
  lines.push(`merged_into: ${object.mergedInto === null ? "null" : yamlString(object.mergedInto)}`);

  return `${lines.join("\n")}\n---\n\n${normalizeBody(snapshot.body)}\n`;
}

export async function materializeCanonicalMarkdown(
  options: MaterializeCanonicalMarkdownOptions,
): Promise<MaterializationManifest> {
  assertEventOffset(options.sourceEventOffset);
  const registry = normalizeCanonicalRegistry(validateCanonicalRegistry(options.registry));
  const desired = buildDesiredFiles(registry, options.contents, {
    sensitiveSourcesEnabled: options.sensitiveSourcesEnabled,
  });
  assertAbsoluteNonRoot(options.outputRoot, "output root");
  for (const sourceRoot of options.rawSourceRoots) {
    assertAbsoluteNonRoot(sourceRoot, "raw source root");
  }

  const outputRoot = await prepareOutputRoot(options.outputRoot, options.rawSourceRoots);
  const previous = await readManifest(outputRoot);
  const ownedFiles = new Map(previous?.files.map((file) => [file.path, file]) ?? []);
  const ownedPaths = new Set(ownedFiles.keys());
  const desiredPaths = new Set(desired.map((file) => file.path));
  const staleFiles: string[] = [];
  const filesToWrite: { readonly absolutePath: string; readonly file: DesiredFile }[] = [];

  for (const stalePath of [...ownedPaths].filter((filePath) => !desiredPaths.has(filePath))) {
    const absolutePath = resolveOutputPath(outputRoot, stalePath);
    const status = await safeLstat(absolutePath);
    if (!status) continue;
    if (!status.isFile() || status.isSymbolicLink()) {
      throw new MarkdownMaterializerError(
        "unsafe_output_path",
        `Owned generated path is not a safe file: ${stalePath}.`,
      );
    }
    const previousFile = ownedFiles.get(stalePath);
    const currentChecksum = sha256(await readFile(absolutePath, "utf8"));
    if (!previousFile || currentChecksum !== previousFile.checksum) {
      throw new MarkdownMaterializerError(
        "unowned_output_collision",
        `Refusing to remove modified generated output: ${stalePath}.`,
      );
    }
    staleFiles.push(absolutePath);
  }

  for (const file of desired) {
    const absolutePath = resolveOutputPath(outputRoot, file.path);
    await prepareParentDirectory(outputRoot, path.dirname(absolutePath));
    const status = await safeLstat(absolutePath);
    if (status?.isSymbolicLink()) {
      throw new MarkdownMaterializerError(
        "unsafe_output_path",
        `Refusing to follow generated-output symlink: ${file.path}.`,
      );
    }
    if (status && !status.isFile()) {
      throw new MarkdownMaterializerError(
        "unsafe_output_path",
        `Generated output target is not a file: ${file.path}.`,
      );
    }
    if (status) {
      const currentChecksum = sha256(await readFile(absolutePath, "utf8"));
      const previousFile = ownedFiles.get(file.path);
      if (
        currentChecksum !== file.checksum &&
        (!previousFile || currentChecksum !== previousFile.checksum)
      ) {
        throw new MarkdownMaterializerError(
          "unowned_output_collision",
          `Refusing to overwrite unowned or modified output: ${file.path}.`,
        );
      }
      if (currentChecksum === file.checksum) continue;
    }
    filesToWrite.push({ absolutePath, file });
  }

  for (const staleFile of staleFiles) await unlink(staleFile);
  for (const { absolutePath, file } of filesToWrite) {
    await atomicWrite(absolutePath, file.content);
  }

  const manifest: MaterializationManifest = {
    manifest_version: 1,
    source_event_offset: options.sourceEventOffset,
    registry_checksum: checksumCanonicalRegistry(registry),
    files: desired.map(({ content: _content, ...file }) => file),
  };
  await atomicWrite(path.join(outputRoot, manifestFileName), encodeManifest(manifest));
  return manifest;
}

function buildDesiredFiles(
  registry: CanonicalRegistry,
  contents: readonly CanonicalContentSnapshot[],
  options: { readonly sensitiveSourcesEnabled: boolean },
): DesiredFile[] {
  const contentById = new Map<CanonicalId, CanonicalContentSnapshot>();
  const objectIds = new Set(registry.objects.map((object) => object.canonicalId));
  for (const content of contents) {
    parseCanonicalId(content.canonicalId);
    if (!objectIds.has(content.canonicalId)) {
      throw new MarkdownMaterializerError(
        "content_identity_mismatch",
        `Content snapshot ${content.canonicalId} has no canonical registry object.`,
      );
    }
    if (contentById.has(content.canonicalId)) {
      throw new MarkdownMaterializerError(
        "content_identity_mismatch",
        `Content snapshot ${content.canonicalId} appears more than once.`,
      );
    }
    contentById.set(content.canonicalId, content);
  }

  const desired: DesiredFile[] = [];
  for (const object of registry.objects) {
    if (object.lifecycle === "active") {
      const content = contentById.get(object.canonicalId);
      if (!content) {
        throw new MarkdownMaterializerError(
          "content_identity_mismatch",
          `Active canonical object ${object.canonicalId} has no accepted content snapshot.`,
        );
      }
      validateContentForObject(object, content, options);
      const rendered = renderCanonicalMarkdown(object, content);
      const outputPath = requireRelativeMarkdownPath(object.currentPath);
      if (outputPath.toLowerCase().startsWith(".tombstones/")) {
        throw new MarkdownMaterializerError(
          "unsafe_output_path",
          "Active canonical content cannot use the reserved .tombstones namespace.",
        );
      }
      desired.push({
        canonical_id: object.canonicalId,
        kind: "active",
        path: outputPath,
        checksum: sha256(rendered),
        content: rendered,
      });
    } else {
      const rendered = renderTombstoneMarkdown(object);
      desired.push({
        canonical_id: object.canonicalId,
        kind: "tombstone",
        path: `.tombstones/${object.canonicalId}.md`,
        checksum: sha256(rendered),
        content: rendered,
      });
    }
  }
  const portablePaths = desired.map((file) => file.path.toLowerCase());
  if (new Set(portablePaths).size !== portablePaths.length) {
    throw new MarkdownMaterializerError(
      "unsafe_output_path",
      "Materialized paths collide on a case-insensitive filesystem.",
    );
  }
  return desired.sort((left, right) => compareText(left.path, right.path));
}

function validateContentForObject(
  object: CanonicalObject,
  snapshot: CanonicalContentSnapshot,
  options: { readonly sensitiveSourcesEnabled: boolean },
): void {
  if (snapshot.canonicalId !== object.canonicalId || snapshot.objectType !== object.objectType) {
    throw new MarkdownMaterializerError(
      "content_identity_mismatch",
      `Content identity/type does not match canonical object ${object.canonicalId}.`,
    );
  }
  if (
    !contentTypes.has(snapshot.objectType) ||
    !maturities.has(snapshot.maturity) ||
    !reviewStates.has(snapshot.reviewState) ||
    !confidences.has(snapshot.confidence) ||
    snapshot.title.trim() !== snapshot.title ||
    snapshot.title.length < 1 ||
    snapshot.title.length > 200 ||
    snapshot.createdAt !== object.createdAt ||
    !isTimestamp(snapshot.createdAt) ||
    snapshot.provenance.length < 1 ||
    snapshot.provenance.length > 100 ||
    snapshot.body.includes("\u0000")
  ) {
    throw new MarkdownMaterializerError("invalid_content", "Invalid canonical content snapshot.");
  }
  if (snapshot.effectiveDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(snapshot.effectiveDate)) {
    throw new MarkdownMaterializerError("invalid_content", "Invalid content effective date.");
  }
  validateContentPolicy({
    sensitivity: snapshot.sensitivity,
    provider_policy: snapshot.providerPolicy,
  });
  const ingest = evaluateIngestPolicy(snapshot.sensitivity, options);
  if (ingest.decision !== "allow") {
    throw new MarkdownMaterializerError(
      "content_policy_blocked",
      `Content policy blocks materialization: ${ingest.reason}.`,
    );
  }
  validateProvenance(snapshot.provenance);
  if (
    snapshot.related.some((related) => !/^\[\[[^\]\r\n]{1,1024}\]\]$/.test(related)) ||
    new Set(snapshot.related).size !== snapshot.related.length
  ) {
    throw new MarkdownMaterializerError("invalid_content", "Invalid related-link list.");
  }
  const secretScanInput = [
    snapshot.title,
    snapshot.body,
    ...snapshot.provenance.map((source) => source.sourceUrl),
  ].join("\n");
  if (containsSecretLikeContent(secretScanInput)) {
    throw new MarkdownMaterializerError(
      "secret_like_content",
      `Content ${object.canonicalId} contains secret-like content and was not materialized.`,
    );
  }
}

function validateProvenance(provenance: readonly ContentProvenance[]): void {
  const sourceIds = new Set<string>();
  for (const source of provenance) {
    parseEventId(source.sourceEventId);
    if (
      sourceIds.has(source.sourceEventId) ||
      !provenanceChannels.has(source.channel) ||
      source.sourceUrl.trim() !== source.sourceUrl ||
      source.sourceUrl.length < 1 ||
      source.sourceUrl.length > 2_048 ||
      !isTimestamp(source.capturedAt)
    ) {
      throw new MarkdownMaterializerError("invalid_content", "Invalid content provenance.");
    }
    sourceIds.add(source.sourceEventId);
  }
}

function renderTombstoneMarkdown(object: CanonicalObject): string {
  if (object.lifecycle !== "tombstone") {
    throw new MarkdownMaterializerError(
      "invalid_content",
      "Tombstone renderer requires tombstone.",
    );
  }
  const lines = [
    "---",
    "schema_version: osborn-tombstone-v1",
    `canonical_id: ${yamlString(object.canonicalId)}`,
    `object_type: ${yamlString(object.objectType)}`,
    'lifecycle: "tombstone"',
    `merged_into: ${object.mergedInto === null ? "null" : yamlString(object.mergedInto)}`,
  ];
  appendStringArray(lines, "derived_from", [...object.derivedFrom].sort(compareText));
  lines.push(
    `created: ${yamlString(object.createdAt)}`,
    `updated: ${yamlString(object.updatedAt)}`,
    "---",
    "",
    "# Canonical tombstone",
    "",
    "Content removed by an authoritative canonical lifecycle event.",
    "",
  );
  return lines.join("\n");
}

async function prepareOutputRoot(
  outputRootInput: string,
  rawSourceRoots: readonly string[],
): Promise<string> {
  const outputRoot = path.resolve(outputRootInput);
  const rawRealPaths = await Promise.all(rawSourceRoots.map((sourceRoot) => realpath(sourceRoot)));
  const existing = await safeLstat(outputRoot);
  if (existing?.isSymbolicLink() || (existing && !existing.isDirectory())) {
    throw new MarkdownMaterializerError(
      "invalid_output_root",
      "Materialization output root must be a real directory, not a file or symlink.",
    );
  }
  const plannedRealPath = await resolvePlannedRealPath(outputRoot);
  for (const rawRealPath of rawRealPaths) {
    if (pathsOverlap(plannedRealPath, rawRealPath)) {
      throw new MarkdownMaterializerError(
        "source_output_overlap",
        "Materialization output root overlaps a raw source root.",
      );
    }
  }
  await mkdir(outputRoot, { recursive: true });
  const outputRealPath = await realpath(outputRoot);
  for (const rawRealPath of rawRealPaths) {
    if (pathsOverlap(outputRealPath, rawRealPath)) {
      throw new MarkdownMaterializerError(
        "source_output_overlap",
        "Materialization output root overlaps a raw source root.",
      );
    }
  }
  return outputRealPath;
}

async function resolvePlannedRealPath(targetPath: string): Promise<string> {
  const missingSegments: string[] = [];
  let existingPath = targetPath;
  while (!(await safeLstat(existingPath))) {
    const parent = path.dirname(existingPath);
    if (parent === existingPath) {
      throw new MarkdownMaterializerError(
        "invalid_output_root",
        "Could not resolve an existing parent for the output root.",
      );
    }
    missingSegments.unshift(path.basename(existingPath));
    existingPath = parent;
  }
  return path.join(await realpath(existingPath), ...missingSegments);
}

async function readManifest(outputRoot: string): Promise<MaterializationManifest | null> {
  const manifestPath = path.join(outputRoot, manifestFileName);
  const status = await safeLstat(manifestPath);
  if (!status) return null;
  if (!status.isFile() || status.isSymbolicLink()) {
    throw new MarkdownMaterializerError("invalid_manifest", "Materialization manifest is unsafe.");
  }
  let value: unknown;
  try {
    value = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch {
    throw new MarkdownMaterializerError("invalid_manifest", "Materialization manifest is invalid.");
  }
  return validateManifest(value);
}

function validateManifest(value: unknown): MaterializationManifest {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["files", "manifest_version", "registry_checksum", "source_event_offset"])
  ) {
    throw new MarkdownMaterializerError("invalid_manifest", "Manifest envelope is invalid.");
  }
  if (
    value.manifest_version !== 1 ||
    !Number.isSafeInteger(value.source_event_offset) ||
    (value.source_event_offset as number) < 0 ||
    typeof value.registry_checksum !== "string" ||
    !checksumPattern.test(value.registry_checksum) ||
    !Array.isArray(value.files)
  ) {
    throw new MarkdownMaterializerError("invalid_manifest", "Manifest fields are invalid.");
  }

  const files = value.files.map((candidate) => {
    if (
      !isRecord(candidate) ||
      !hasExactKeys(candidate, ["canonical_id", "checksum", "kind", "path"]) ||
      typeof candidate.canonical_id !== "string" ||
      typeof candidate.path !== "string" ||
      (candidate.kind !== "active" && candidate.kind !== "tombstone") ||
      typeof candidate.checksum !== "string" ||
      !checksumPattern.test(candidate.checksum)
    ) {
      throw new MarkdownMaterializerError("invalid_manifest", "Manifest file entry is invalid.");
    }
    const parsed = {
      canonical_id: parseCanonicalId(candidate.canonical_id),
      kind: candidate.kind,
      path: requireRelativeMarkdownPath(candidate.path),
      checksum: candidate.checksum as Sha256Checksum,
    } satisfies MaterializedFile;
    if (
      (parsed.kind === "tombstone" && parsed.path !== `.tombstones/${parsed.canonical_id}.md`) ||
      (parsed.kind === "active" && parsed.path.startsWith(".tombstones/"))
    ) {
      throw new MarkdownMaterializerError("invalid_manifest", "Manifest file kind/path mismatch.");
    }
    return parsed;
  });
  if (
    new Set(files.map((file) => file.path)).size !== files.length ||
    new Set(files.map((file) => file.canonical_id)).size !== files.length
  ) {
    throw new MarkdownMaterializerError(
      "invalid_manifest",
      "Manifest file entries are duplicated.",
    );
  }
  return {
    manifest_version: 1,
    source_event_offset: value.source_event_offset as number,
    registry_checksum: value.registry_checksum as Sha256Checksum,
    files,
  };
}

async function prepareParentDirectory(outputRoot: string, parentPath: string): Promise<void> {
  const relative = path.relative(outputRoot, parentPath);
  let current = outputRoot;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const status = await safeLstat(current);
    if (status?.isSymbolicLink() || (status && !status.isDirectory())) {
      throw new MarkdownMaterializerError(
        "unsafe_output_path",
        `Generated output parent is unsafe: ${path.relative(outputRoot, current)}.`,
      );
    }
    if (!status) await mkdir(current);
  }
}

function resolveOutputPath(outputRoot: string, relativePath: string): string {
  requireRelativeMarkdownPath(relativePath);
  const absolutePath = path.resolve(outputRoot, relativePath);
  const relative = path.relative(outputRoot, absolutePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new MarkdownMaterializerError("unsafe_output_path", "Output path escapes its root.");
  }
  return absolutePath;
}

function requireRelativeMarkdownPath(value: string | null): string {
  if (
    value === null ||
    value.trim() !== value ||
    value.length < 1 ||
    value.length > 1_024 ||
    path.isAbsolute(value) ||
    value.includes("\\") ||
    value.includes("\u0000") ||
    value.includes("\r") ||
    value.includes("\n") ||
    !value.endsWith(".md") ||
    value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new MarkdownMaterializerError("unsafe_output_path", "Invalid relative Markdown path.");
  }
  return value;
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  const temporaryPath = path.join(
    path.dirname(filePath),
    `.osborn-${path.basename(filePath)}-${crypto.randomUUID()}.tmp`,
  );
  try {
    await writeFile(temporaryPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temporaryPath, filePath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

function encodeManifest(manifest: MaterializationManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function appendStringArray(lines: string[], key: string, values: readonly string[]): void {
  if (values.length === 0) {
    lines.push(`${key}: []`);
    return;
  }
  lines.push(`${key}:`);
  for (const value of values) lines.push(`  - ${yamlString(value)}`);
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function normalizeBody(body: string): string {
  const normalized = body.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
  if (normalized.length === 0) {
    throw new MarkdownMaterializerError("invalid_content", "Content body must not be empty.");
  }
  return normalized;
}

function sha256(value: string): Sha256Checksum {
  const digest = new Bun.CryptoHasher("sha256").update(value).digest("hex");
  return `sha256:${digest}`;
}

function assertEventOffset(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new MarkdownMaterializerError(
      "invalid_content",
      "sourceEventOffset must be a non-negative safe integer.",
    );
  }
}

function assertAbsoluteNonRoot(value: string, label: string): void {
  if (!path.isAbsolute(value) || path.parse(value).root === path.resolve(value)) {
    throw new MarkdownMaterializerError(
      "invalid_output_root",
      `${label} must be an absolute non-root path.`,
    );
  }
}

function pathsOverlap(left: string, right: string): boolean {
  return isWithin(left, right) || isWithin(right, left);
}

function isWithin(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isTimestamp(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join("\u0000") === [...keys].sort().join("\u0000");
}

async function safeLstat(filePath: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return null;
    throw error;
  }
}

function isNodeError(error: unknown): error is Error & { readonly code: string } {
  return error instanceof Error && "code" in error && typeof error.code === "string";
}
