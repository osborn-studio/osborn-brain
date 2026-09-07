import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import versionManifest from "../../config/version-manifest.json" with { type: "json" };
import { checksumCanonicalRegistry } from "../domain/canonical-events.ts";
import type { CanonicalId, CanonicalRegistry } from "../domain/canonical-identity.ts";
import { parseCanonicalId, validateCanonicalRegistry } from "../domain/canonical-identity.ts";
import type { Sha256Checksum } from "../domain/event-ledger.ts";
import type {
  MaterializationManifest,
  MaterializedFile,
} from "../materialization/markdown-materializer.ts";
import {
  type CanaryCommandResult,
  defineCanaryCommand,
  runCommandWithHardTimeout,
} from "./gbrain-canary.ts";
import { resolveIsolatedGbrainHome } from "./gbrain-environment.ts";

export interface GbrainSyncInput {
  readonly markdownRoot: string;
  readonly registry: CanonicalRegistry;
  readonly manifest: MaterializationManifest;
}

export type GbrainSyncState = "error" | "ok" | "timeout";

export interface GbrainSyncResult {
  readonly state: GbrainSyncState;
  readonly projection_offset: number | null;
  readonly registry_checksum: Sha256Checksum | null;
  readonly detail_code: string | null;
}

export interface GbrainQueryInput {
  readonly query: string;
  readonly limit: number;
  readonly requiredEventOffset: number;
  readonly registry: CanonicalRegistry;
}

export interface GbrainSearchHit {
  readonly canonical_id: CanonicalId;
  readonly path: string;
  readonly title: string;
  readonly excerpt: string;
  readonly score: number;
  readonly source_event_offset: number;
}

export type GbrainQueryState =
  | "disconnected"
  | "error"
  | "mapping_error"
  | "ok"
  | "stale"
  | "timeout";

export interface GbrainQueryResult {
  readonly state: GbrainQueryState;
  readonly hits: readonly GbrainSearchHit[];
  readonly projection_offset: number | null;
  readonly required_event_offset: number;
  readonly detail_code: string | null;
}

export interface GbrainAdapter {
  sync(input: GbrainSyncInput): Promise<GbrainSyncResult>;
  query(input: GbrainQueryInput): Promise<GbrainQueryResult>;
}

export const GBRAIN_REQUIRED_DOCTOR_CHECKS = [
  "connection",
  "pgvector",
  "rls",
  "schema_version",
  "integrity",
  "jsonb_integrity",
  "frontmatter_integrity",
  "source_routing_health",
] as const;

export type GbrainRequiredDoctorCheck = (typeof GBRAIN_REQUIRED_DOCTOR_CHECKS)[number];
export type GbrainDoctorCheckState = "ok" | "warn" | "fail" | "missing";
export type GbrainDoctorState = "ok" | "disconnected" | "error" | "timeout";

export interface GbrainDoctorResult {
  readonly state: GbrainDoctorState;
  readonly projection_offset: number | null;
  readonly required_checks: Readonly<Record<GbrainRequiredDoctorCheck, GbrainDoctorCheckState>>;
  readonly warning_count: number;
  readonly duration_ms: number | null;
  readonly detail_code: string | null;
}

export interface GbrainDoctorProbe {
  doctor(): Promise<GbrainDoctorResult>;
}

export interface GbrainCliAdapterOptions {
  readonly upstreamPath: string;
  readonly homePath: string;
  readonly commandTimeoutMs?: number;
  readonly queryTimeoutMs?: number;
}

interface AdapterMapping {
  readonly slug: string;
  readonly canonical_id: CanonicalId;
  readonly path: string;
  readonly checksum: Sha256Checksum;
}

interface AdapterCheckpoint {
  readonly checkpoint_version: 1;
  readonly projection_offset: number;
  readonly registry_checksum: Sha256Checksum;
  readonly upstream_commit: string;
  readonly upstream_version: string;
  readonly mappings: readonly AdapterMapping[];
}

interface RawGbrainSearchResult {
  readonly slug: string;
  readonly title: string;
  readonly chunk_text: string;
  readonly score: number;
  readonly stale: boolean;
}

const expectedCommit = versionManifest.gbrain.commit;
const expectedVersion = versionManifest.gbrain.version;
const checkpointFileName = "osborn-gbrain-projection-checkpoint.json";
const sourceDirectoryName = "osborn-gbrain-source";
const checksumPattern = /^sha256:[0-9a-f]{64}$/;

export class FakeGbrainAdapter implements GbrainAdapter, GbrainDoctorProbe {
  #checkpoint: AdapterCheckpoint | null = null;

  constructor(readonly configuredHits: readonly GbrainSearchHit[] = []) {}

  async sync(input: GbrainSyncInput): Promise<GbrainSyncResult> {
    const validated = validateSyncInput(input);
    this.#checkpoint = {
      checkpoint_version: 1,
      projection_offset: input.manifest.source_event_offset,
      registry_checksum: input.manifest.registry_checksum,
      upstream_commit: expectedCommit,
      upstream_version: expectedVersion,
      mappings: validated.mappings,
    };
    return syncSuccess(this.#checkpoint);
  }

  async query(input: GbrainQueryInput): Promise<GbrainQueryResult> {
    validateQueryInput(input);
    const freshness = evaluateFreshness(this.#checkpoint, input);
    if (freshness) return freshness;
    const checkpoint = this.#checkpoint;
    if (!checkpoint) return disconnectedResult(input.requiredEventOffset);
    const activeIds = new Set(
      input.registry.objects
        .filter((object) => object.lifecycle === "active")
        .map((object) => object.canonicalId),
    );
    if (this.configuredHits.some((hit) => !activeIds.has(hit.canonical_id))) {
      return queryFailure(
        "mapping_error",
        checkpoint,
        input.requiredEventOffset,
        "inactive_mapping",
      );
    }
    return {
      state: "ok",
      hits: this.configuredHits.slice(0, input.limit).map((hit) => ({
        ...hit,
        source_event_offset: checkpoint.projection_offset,
      })),
      projection_offset: checkpoint.projection_offset,
      required_event_offset: input.requiredEventOffset,
      detail_code: null,
    };
  }

  async doctor(): Promise<GbrainDoctorResult> {
    if (!this.#checkpoint) {
      return doctorFailure("disconnected", null, "engine_home_missing", null);
    }
    return {
      state: "ok",
      projection_offset: this.#checkpoint.projection_offset,
      required_checks: requiredDoctorChecks("ok"),
      warning_count: 0,
      duration_ms: 0,
      detail_code: null,
    };
  }
}

export class GbrainCliAdapter implements GbrainAdapter, GbrainDoctorProbe {
  readonly #upstreamPath: string;
  readonly #homePath: string;
  readonly #commandTimeoutMs: number;
  readonly #queryTimeoutMs: number;
  #verifiedUpstream = false;

  constructor(options: GbrainCliAdapterOptions) {
    this.#upstreamPath = assertAbsoluteNonRoot(options.upstreamPath, "gbrain upstream");
    this.#homePath = resolveIsolatedGbrainHome(options.homePath);
    this.#commandTimeoutMs = requireTimeout(options.commandTimeoutMs ?? 120_000);
    this.#queryTimeoutMs = requireTimeout(options.queryTimeoutMs ?? 15_000);
  }

  async sync(input: GbrainSyncInput): Promise<GbrainSyncResult> {
    let checkpoint: AdapterCheckpoint | null = null;
    try {
      const validated = validateSyncInput(input);
      await this.#prepareHome();
      const verified = await this.#verifyUpstream();
      if (verified) return commandSyncFailure(verified, checkpoint);
      checkpoint = await this.#readCheckpoint();
      const sourceRoot = path.join(this.#homePath, sourceDirectoryName);
      await this.#mirrorActiveMarkdown(
        input.markdownRoot,
        sourceRoot,
        validated.activeFiles,
        checkpoint,
      );
      const gitResult = await this.#commitSource(sourceRoot);
      if (gitResult) return commandSyncFailure(gitResult, checkpoint);
      const readyResult = await this.#ensureGbrainReady(sourceRoot);
      if (readyResult) return commandSyncFailure(readyResult, checkpoint);

      const nextSlugs = new Set(validated.mappings.map((mapping) => mapping.slug));
      for (const stale of checkpoint?.mappings.filter((mapping) => !nextSlugs.has(mapping.slug)) ??
        []) {
        const deletion = await this.#gbrain(
          "delete_stale_projection",
          ["call", "delete_page", JSON.stringify({ slug: stale.slug })],
          this.#commandTimeoutMs,
        );
        if (deletion.timedOut || deletion.exitCode !== 0) {
          return commandSyncFailure(deletion, checkpoint);
        }
      }

      const imported = await this.#gbrain(
        "import_materialized_markdown",
        ["import", sourceRoot, "--no-embed", "--fresh", "--json"],
        this.#commandTimeoutMs,
      );
      if (imported.timedOut || imported.exitCode !== 0 || !importSucceeded(imported.stdout)) {
        return commandSyncFailure(imported, checkpoint, "import_failed");
      }

      const next: AdapterCheckpoint = {
        checkpoint_version: 1,
        projection_offset: input.manifest.source_event_offset,
        registry_checksum: input.manifest.registry_checksum,
        upstream_commit: expectedCommit,
        upstream_version: expectedVersion,
        mappings: validated.mappings,
      };
      await atomicWriteJson(path.join(this.#homePath, checkpointFileName), next);
      return syncSuccess(next);
    } catch {
      return {
        state: "error",
        projection_offset: checkpoint?.projection_offset ?? null,
        registry_checksum: checkpoint?.registry_checksum ?? null,
        detail_code: "adapter_sync_error",
      };
    }
  }

  async query(input: GbrainQueryInput): Promise<GbrainQueryResult> {
    try {
      validateQueryInput(input);
      await this.#prepareHome();
      const checkpoint = await this.#readCheckpoint();
      const freshness = evaluateFreshness(checkpoint, input);
      if (freshness) return freshness;
      if (!checkpoint) return disconnectedResult(input.requiredEventOffset);
      const verified = await this.#verifyUpstream();
      if (verified) {
        return queryFailure(
          verified.timedOut ? "timeout" : "error",
          checkpoint,
          input.requiredEventOffset,
          verified.timedOut ? "upstream_verification_timeout" : "upstream_verification_failed",
        );
      }

      const searched = await this.#gbrain(
        "query_projection",
        [
          "call",
          "search",
          JSON.stringify({ query: input.query, limit: input.limit, mode: "conservative" }),
        ],
        this.#queryTimeoutMs,
      );
      if (searched.timedOut) {
        return queryFailure("timeout", checkpoint, input.requiredEventOffset, "query_timeout");
      }
      if (searched.exitCode !== 0) {
        return queryFailure("error", checkpoint, input.requiredEventOffset, "query_command_failed");
      }
      const rows = parseSearchResults(searched.stdout);
      if (!rows) {
        return queryFailure("error", checkpoint, input.requiredEventOffset, "invalid_query_output");
      }
      if (rows.some((row) => row.stale)) {
        return queryFailure("stale", checkpoint, input.requiredEventOffset, "gbrain_result_stale");
      }
      const translated = translateHits(rows, checkpoint, input.registry);
      if (!translated) {
        return queryFailure(
          "mapping_error",
          checkpoint,
          input.requiredEventOffset,
          "canonical_mapping_failed",
        );
      }
      return {
        state: "ok",
        hits: translated,
        projection_offset: checkpoint.projection_offset,
        required_event_offset: input.requiredEventOffset,
        detail_code: null,
      };
    } catch {
      return {
        state: "error",
        hits: [],
        projection_offset: null,
        required_event_offset: safeRequiredOffset(input.requiredEventOffset),
        detail_code: "adapter_query_error",
      };
    }
  }

  async doctor(): Promise<GbrainDoctorResult> {
    let projectionOffset: number | null = null;
    try {
      const homeStatus = await safeLstat(this.#homePath);
      if (!homeStatus) {
        return doctorFailure("disconnected", null, "engine_home_missing", null);
      }
      if (!homeStatus.isDirectory() || homeStatus.isSymbolicLink()) {
        return doctorFailure("error", null, "unsafe_engine_home", null);
      }
      const checkpoint = await this.#readCheckpoint();
      projectionOffset = checkpoint?.projection_offset ?? null;
      const configStatus = await safeLstat(path.join(this.#homePath, ".gbrain", "config.json"));
      if (!configStatus) {
        return doctorFailure("disconnected", projectionOffset, "engine_config_missing", null);
      }
      if (!configStatus.isFile() || configStatus.isSymbolicLink()) {
        return doctorFailure("error", projectionOffset, "unsafe_engine_config", null);
      }
      const verified = await this.#verifyUpstream();
      if (verified) {
        return doctorFailure(
          verified.timedOut ? "timeout" : "error",
          projectionOffset,
          verified.timedOut ? "upstream_verification_timeout" : "upstream_verification_failed",
          verified.durationMs,
        );
      }
      const command = await this.#gbrain(
        "doctor_projection",
        ["doctor", "--json", "--progress-json"],
        this.#commandTimeoutMs,
      );
      if (command.timedOut) {
        return doctorFailure(
          "timeout",
          projectionOffset,
          "engine_doctor_timeout",
          command.durationMs,
        );
      }
      return parseGbrainDoctorCommand(command, projectionOffset);
    } catch {
      return doctorFailure("error", projectionOffset, "engine_doctor_error", null);
    }
  }

  async #prepareHome(): Promise<void> {
    const existing = await safeLstat(this.#homePath);
    if (existing?.isSymbolicLink() || (existing && !existing.isDirectory())) {
      throw new Error("Unsafe gbrain home");
    }
    await mkdir(this.#homePath, { recursive: true, mode: 0o700 });
  }

  async #verifyUpstream(): Promise<CanaryCommandResult | null> {
    if (this.#verifiedUpstream) return null;
    const version = (await readFile(path.join(this.#upstreamPath, "VERSION"), "utf8")).trim();
    if (version !== expectedVersion) throw new Error("Unexpected gbrain version");
    const commit = await this.#command(
      "verify_upstream_commit",
      "git",
      ["rev-parse", "HEAD"],
      this.#upstreamPath,
      this.#commandTimeoutMs,
    );
    if (commit.timedOut || commit.exitCode !== 0 || commit.stdout.trim() !== expectedCommit) {
      return commit;
    }
    this.#verifiedUpstream = true;
    return null;
  }

  async #ensureGbrainReady(sourceRoot: string): Promise<CanaryCommandResult | null> {
    const configPath = path.join(this.#homePath, ".gbrain", "config.json");
    if (!(await safeLstat(configPath))) {
      const initialized = await this.#gbrain(
        "init_pglite",
        ["init", "--pglite", "--repo", sourceRoot, "--no-embedding", "--yes", "--json"],
        this.#commandTimeoutMs,
      );
      if (initialized.timedOut || initialized.exitCode !== 0) return initialized;
      for (const setting of [
        ["search.mode", "conservative"],
        ["search.mcp_keyword_only", "true"],
      ]) {
        const configured = await this.#gbrain(
          "configure_keyword_search",
          ["config", "set", setting[0] ?? "", setting[1] ?? ""],
          this.#commandTimeoutMs,
        );
        if (configured.timedOut || configured.exitCode !== 0) return configured;
      }
    }
    return null;
  }

  async #commitSource(sourceRoot: string): Promise<CanaryCommandResult | null> {
    const gitStatus = await safeLstat(path.join(sourceRoot, ".git"));
    if (gitStatus?.isSymbolicLink() || (gitStatus && !gitStatus.isDirectory())) {
      throw new Error("Unsafe adapter source repository");
    }
    if (!gitStatus) {
      for (const [name, args] of [
        ["git_init", ["init", "-q", "-b", "main"]],
        ["git_email", ["config", "user.email", "adapter@example.invalid"]],
        ["git_name", ["config", "user.name", "OSBORN Adapter"]],
      ] as const) {
        const result = await this.#command(
          name,
          "git",
          [...args],
          sourceRoot,
          this.#commandTimeoutMs,
        );
        if (result.timedOut || result.exitCode !== 0) return result;
      }
    }
    const added = await this.#command(
      "git_add_projection",
      "git",
      ["add", "-A"],
      sourceRoot,
      this.#commandTimeoutMs,
    );
    if (added.timedOut || added.exitCode !== 0) return added;
    const committed = await this.#command(
      "git_commit_projection",
      "git",
      ["commit", "-q", "--allow-empty", "-m", "sync OSBORN projection"],
      sourceRoot,
      this.#commandTimeoutMs,
    );
    return committed.timedOut || committed.exitCode !== 0 ? committed : null;
  }

  async #mirrorActiveMarkdown(
    markdownRootInput: string,
    sourceRoot: string,
    activeFiles: readonly MaterializedFile[],
    checkpoint: AdapterCheckpoint | null,
  ): Promise<void> {
    const markdownRoot = await realpath(assertAbsoluteNonRoot(markdownRootInput, "Markdown root"));
    await mkdir(sourceRoot, { recursive: true, mode: 0o700 });
    const sourceRootStatus = await safeLstat(sourceRoot);
    if (!sourceRootStatus?.isDirectory() || sourceRootStatus.isSymbolicLink()) {
      throw new Error("Unsafe adapter source root");
    }
    const desiredPaths = new Set(activeFiles.map((file) => file.path));
    const priorByPath = new Map(
      checkpoint?.mappings.map((mapping) => [mapping.path, mapping]) ?? [],
    );
    const stalePaths: string[] = [];
    const writes: { destination: string; content: string }[] = [];

    for (const mapping of checkpoint?.mappings ?? []) {
      if (desiredPaths.has(mapping.path)) continue;
      const destination = resolveContainedMarkdownPath(sourceRoot, mapping.path);
      if (!(await ensureSafeContainedDirectory(sourceRoot, path.dirname(mapping.path), false))) {
        continue;
      }
      const status = await safeLstat(destination);
      if (!status) continue;
      if (!status.isFile() || status.isSymbolicLink()) throw new Error("Unsafe stale source path");
      if (sha256(await readFile(destination, "utf8")) !== mapping.checksum) {
        throw new Error("Modified adapter source path");
      }
      stalePaths.push(destination);
    }

    for (const file of activeFiles) {
      const source = resolveContainedMarkdownPath(markdownRoot, file.path);
      const sourceStatus = await safeLstat(source);
      if (!sourceStatus?.isFile() || sourceStatus.isSymbolicLink()) {
        throw new Error("Unsafe materialized input path");
      }
      if ((await realpath(source)) !== source) {
        throw new Error("Materialized input traversed a symbolic link");
      }
      const content = await readFile(source, "utf8");
      if (sha256(content) !== file.checksum) throw new Error("Materialized checksum mismatch");
      const destination = resolveContainedMarkdownPath(sourceRoot, file.path);
      await ensureSafeContainedDirectory(sourceRoot, path.dirname(file.path), false);
      const destinationStatus = await safeLstat(destination);
      if (
        destinationStatus?.isSymbolicLink() ||
        (destinationStatus && !destinationStatus.isFile())
      ) {
        throw new Error("Unsafe adapter source destination");
      }
      if (destinationStatus) {
        const existingChecksum = sha256(await readFile(destination, "utf8"));
        const prior = priorByPath.get(file.path);
        if (existingChecksum !== file.checksum && existingChecksum !== prior?.checksum) {
          throw new Error("Modified adapter source destination");
        }
        if (existingChecksum === file.checksum) continue;
      }
      writes.push({ destination, content });
    }

    for (const stalePath of stalePaths) await unlink(stalePath);
    for (const write of writes) {
      const relativeDirectory = path.relative(sourceRoot, path.dirname(write.destination));
      await ensureSafeContainedDirectory(sourceRoot, relativeDirectory, true);
      await atomicWriteText(write.destination, write.content);
    }
  }

  async #readCheckpoint(): Promise<AdapterCheckpoint | null> {
    const checkpointPath = path.join(this.#homePath, checkpointFileName);
    const status = await safeLstat(checkpointPath);
    if (!status) return null;
    if (!status.isFile() || status.isSymbolicLink()) throw new Error("Unsafe adapter checkpoint");
    return validateCheckpoint(JSON.parse(await readFile(checkpointPath, "utf8")) as unknown);
  }

  #gbrain(name: string, args: string[], timeoutMs: number): Promise<CanaryCommandResult> {
    return this.#command(
      name,
      "bun",
      ["run", path.join(this.#upstreamPath, "src", "cli.ts"), ...args],
      this.#upstreamPath,
      timeoutMs,
    );
  }

  #command(
    name: string,
    executable: string,
    args: string[],
    cwd: string,
    timeoutMs: number,
  ): Promise<CanaryCommandResult> {
    return runCommandWithHardTimeout(
      defineCanaryCommand({
        name,
        executable,
        args,
        cwd,
        env: isolatedEnvironment(this.#homePath),
        timeoutMs,
      }),
    );
  }
}

function validateSyncInput(input: GbrainSyncInput): {
  readonly activeFiles: readonly MaterializedFile[];
  readonly mappings: readonly AdapterMapping[];
} {
  const registry = validateCanonicalRegistry(input.registry);
  if (
    !Number.isSafeInteger(input.manifest.source_event_offset) ||
    input.manifest.source_event_offset < 0 ||
    input.manifest.registry_checksum !== checksumCanonicalRegistry(registry)
  ) {
    throw new Error("Materialization manifest is stale or invalid");
  }
  const objects = new Map(registry.objects.map((object) => [object.canonicalId, object]));
  const activeFiles = input.manifest.files.filter((file) => file.kind === "active");
  const mappings = activeFiles.map((file) => {
    const object = objects.get(file.canonical_id);
    if (
      object?.lifecycle !== "active" ||
      object.currentPath !== file.path ||
      !checksumPattern.test(file.checksum)
    ) {
      throw new Error("Active materialization file does not match Registry");
    }
    return {
      slug: slugFromPath(file.path),
      canonical_id: file.canonical_id,
      path: file.path,
      checksum: file.checksum,
    };
  });
  if (
    activeFiles.length !==
      registry.objects.filter((object) => object.lifecycle === "active").length ||
    new Set(mappings.map((mapping) => mapping.slug)).size !== mappings.length
  ) {
    throw new Error("Materialization manifest does not cover active Registry objects");
  }
  return {
    activeFiles: [...activeFiles].sort((left, right) => compareText(left.path, right.path)),
    mappings: mappings.sort((left, right) => compareText(left.slug, right.slug)),
  };
}

function validateQueryInput(input: GbrainQueryInput): void {
  validateCanonicalRegistry(input.registry);
  if (
    typeof input.query !== "string" ||
    input.query.trim() !== input.query ||
    input.query.length < 1 ||
    input.query.length > 2_000 ||
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > 50 ||
    !Number.isSafeInteger(input.requiredEventOffset) ||
    input.requiredEventOffset < 0
  ) {
    throw new Error("Invalid gbrain adapter query");
  }
}

function evaluateFreshness(
  checkpoint: AdapterCheckpoint | null,
  input: GbrainQueryInput,
): GbrainQueryResult | null {
  if (!checkpoint) return disconnectedResult(input.requiredEventOffset);
  if (
    checkpoint.projection_offset < input.requiredEventOffset ||
    checkpoint.registry_checksum !== checksumCanonicalRegistry(input.registry)
  ) {
    return queryFailure("stale", checkpoint, input.requiredEventOffset, "projection_stale");
  }
  return null;
}

function translateHits(
  rows: readonly RawGbrainSearchResult[],
  checkpoint: AdapterCheckpoint,
  registry: CanonicalRegistry,
): GbrainSearchHit[] | null {
  const mappingBySlug = new Map(checkpoint.mappings.map((mapping) => [mapping.slug, mapping]));
  const objects = new Map(registry.objects.map((object) => [object.canonicalId, object]));
  const hits = new Map<CanonicalId, GbrainSearchHit>();
  for (const row of rows) {
    const mapping = mappingBySlug.get(row.slug);
    if (!mapping) return null;
    const object = objects.get(mapping.canonical_id);
    if (
      object?.lifecycle !== "active" ||
      object.currentPath !== mapping.path ||
      hits.has(mapping.canonical_id)
    ) {
      if (hits.has(mapping.canonical_id)) continue;
      return null;
    }
    hits.set(mapping.canonical_id, {
      canonical_id: mapping.canonical_id,
      path: mapping.path,
      title: row.title.slice(0, 200),
      excerpt: row.chunk_text.slice(0, 2_000),
      score: row.score,
      source_event_offset: checkpoint.projection_offset,
    });
  }
  return [...hits.values()];
}

function parseSearchResults(stdout: string): RawGbrainSearchResult[] | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  const results: RawGbrainSearchResult[] = [];
  for (const candidate of value) {
    if (
      !isRecord(candidate) ||
      typeof candidate.slug !== "string" ||
      typeof candidate.title !== "string" ||
      typeof candidate.chunk_text !== "string" ||
      typeof candidate.score !== "number" ||
      !Number.isFinite(candidate.score) ||
      typeof candidate.stale !== "boolean"
    ) {
      return null;
    }
    results.push({
      slug: candidate.slug,
      title: candidate.title,
      chunk_text: candidate.chunk_text,
      score: candidate.score,
      stale: candidate.stale,
    });
  }
  return results;
}

function validateCheckpoint(value: unknown): AdapterCheckpoint {
  if (
    !isRecord(value) ||
    value.checkpoint_version !== 1 ||
    !Number.isSafeInteger(value.projection_offset) ||
    (value.projection_offset as number) < 0 ||
    typeof value.registry_checksum !== "string" ||
    !checksumPattern.test(value.registry_checksum) ||
    value.upstream_commit !== expectedCommit ||
    value.upstream_version !== expectedVersion ||
    !Array.isArray(value.mappings)
  ) {
    throw new Error("Invalid gbrain adapter checkpoint");
  }
  const mappings = value.mappings.map((candidate) => {
    if (
      !isRecord(candidate) ||
      typeof candidate.slug !== "string" ||
      typeof candidate.canonical_id !== "string" ||
      typeof candidate.path !== "string" ||
      typeof candidate.checksum !== "string" ||
      !checksumPattern.test(candidate.checksum) ||
      slugFromPath(candidate.path) !== candidate.slug
    ) {
      throw new Error("Invalid gbrain adapter mapping");
    }
    return {
      slug: candidate.slug,
      canonical_id: parseCanonicalId(candidate.canonical_id),
      path: requireRelativeMarkdownPath(candidate.path),
      checksum: candidate.checksum as Sha256Checksum,
    };
  });
  if (
    new Set(mappings.map((mapping) => mapping.slug)).size !== mappings.length ||
    new Set(mappings.map((mapping) => mapping.canonical_id)).size !== mappings.length
  ) {
    throw new Error("Duplicate gbrain adapter mapping");
  }
  return {
    checkpoint_version: 1,
    projection_offset: value.projection_offset as number,
    registry_checksum: value.registry_checksum as Sha256Checksum,
    upstream_commit: expectedCommit,
    upstream_version: expectedVersion,
    mappings,
  };
}

function syncSuccess(checkpoint: AdapterCheckpoint): GbrainSyncResult {
  return {
    state: "ok",
    projection_offset: checkpoint.projection_offset,
    registry_checksum: checkpoint.registry_checksum,
    detail_code: null,
  };
}

function commandSyncFailure(
  command: CanaryCommandResult,
  checkpoint: AdapterCheckpoint | null,
  detailCode?: string,
): GbrainSyncResult {
  return {
    state: command.timedOut ? "timeout" : "error",
    projection_offset: checkpoint?.projection_offset ?? null,
    registry_checksum: checkpoint?.registry_checksum ?? null,
    detail_code: detailCode ?? (command.timedOut ? "command_timeout" : "command_failed"),
  };
}

function parseGbrainDoctorCommand(
  command: CanaryCommandResult,
  projectionOffset: number | null,
): GbrainDoctorResult {
  let report: unknown;
  try {
    report = JSON.parse(command.stdout.trim());
  } catch {
    return doctorFailure(
      "error",
      projectionOffset,
      "invalid_engine_doctor_output",
      command.durationMs,
    );
  }
  if (!isRecord(report) || report.schema_version !== 2 || !Array.isArray(report.checks)) {
    return doctorFailure(
      "error",
      projectionOffset,
      "invalid_engine_doctor_output",
      command.durationMs,
    );
  }
  const checks = requiredDoctorChecks("missing");
  let warningCount = 0;
  const seen = new Set<string>();
  for (const candidate of report.checks) {
    if (
      !isRecord(candidate) ||
      typeof candidate.name !== "string" ||
      (candidate.status !== "ok" && candidate.status !== "warn" && candidate.status !== "fail")
    ) {
      return doctorFailure(
        "error",
        projectionOffset,
        "invalid_engine_doctor_output",
        command.durationMs,
      );
    }
    if (candidate.status === "warn") warningCount++;
    if (!GBRAIN_REQUIRED_DOCTOR_CHECKS.includes(candidate.name as GbrainRequiredDoctorCheck)) {
      continue;
    }
    if (seen.has(candidate.name)) {
      return doctorFailure(
        "error",
        projectionOffset,
        "invalid_engine_doctor_output",
        command.durationMs,
      );
    }
    seen.add(candidate.name);
    checks[candidate.name as GbrainRequiredDoctorCheck] = candidate.status;
  }
  if (command.exitCode !== 0) {
    return {
      state: "error",
      projection_offset: projectionOffset,
      required_checks: checks,
      warning_count: warningCount,
      duration_ms: command.durationMs,
      detail_code: "engine_doctor_failed",
    };
  }
  if (GBRAIN_REQUIRED_DOCTOR_CHECKS.some((name) => checks[name] !== "ok")) {
    return {
      state: "error",
      projection_offset: projectionOffset,
      required_checks: checks,
      warning_count: warningCount,
      duration_ms: command.durationMs,
      detail_code: "required_check_failed",
    };
  }
  return {
    state: "ok",
    projection_offset: projectionOffset,
    required_checks: checks,
    warning_count: warningCount,
    duration_ms: command.durationMs,
    detail_code: null,
  };
}

function doctorFailure(
  state: Exclude<GbrainDoctorState, "ok">,
  projectionOffset: number | null,
  detailCode: string,
  durationMs: number | null,
): GbrainDoctorResult {
  return {
    state,
    projection_offset: projectionOffset,
    required_checks: requiredDoctorChecks("missing"),
    warning_count: 0,
    duration_ms: durationMs,
    detail_code: detailCode,
  };
}

function requiredDoctorChecks(
  state: GbrainDoctorCheckState,
): Record<GbrainRequiredDoctorCheck, GbrainDoctorCheckState> {
  return Object.fromEntries(GBRAIN_REQUIRED_DOCTOR_CHECKS.map((name) => [name, state])) as Record<
    GbrainRequiredDoctorCheck,
    GbrainDoctorCheckState
  >;
}

function queryFailure(
  state: Exclude<GbrainQueryState, "disconnected" | "ok">,
  checkpoint: AdapterCheckpoint,
  requiredEventOffset: number,
  detailCode: string,
): GbrainQueryResult {
  return {
    state,
    hits: [],
    projection_offset: checkpoint.projection_offset,
    required_event_offset: requiredEventOffset,
    detail_code: detailCode,
  };
}

function disconnectedResult(requiredEventOffset: number): GbrainQueryResult {
  return {
    state: "disconnected",
    hits: [],
    projection_offset: null,
    required_event_offset: requiredEventOffset,
    detail_code: "projection_checkpoint_missing",
  };
}

function isolatedEnvironment(homePath: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const key of ["LANG", "LC_ALL", "PATH", "SHELL", "TEMP", "TMP", "TMPDIR", "USER"]) {
    env[key] = Bun.env[key];
  }
  return {
    ...env,
    GBRAIN_HOME: homePath,
    GBRAIN_INIT_SKIP_EMBED_CHECK: "1",
    GBRAIN_NO_ONBOARD_NUDGE: "1",
    GBRAIN_NO_RETRY_CONNECT: "1",
    NO_COLOR: "1",
  };
}

function importSucceeded(stdout: string): boolean {
  try {
    const receipt = stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1);
    if (!receipt) return false;
    const value = JSON.parse(receipt) as unknown;
    return isRecord(value) && value.status === "success" && value.errors === 0;
  } catch {
    return false;
  }
}

function slugFromPath(filePath: string): string {
  return requireRelativeMarkdownPath(filePath).slice(0, -3);
}

function resolveContainedMarkdownPath(root: string, relativePath: string): string {
  requireRelativeMarkdownPath(relativePath);
  const resolved = path.resolve(root, relativePath);
  const relative = path.relative(root, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Path escaped root");
  return resolved;
}

async function ensureSafeContainedDirectory(
  root: string,
  relativeDirectory: string,
  create: boolean,
): Promise<boolean> {
  const normalized = relativeDirectory === "." ? "" : relativeDirectory;
  if (
    path.isAbsolute(normalized) ||
    normalized.includes("\\") ||
    normalized.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new Error("Invalid contained directory");
  }
  let current = root;
  for (const segment of normalized.split("/").filter(Boolean)) {
    current = path.join(current, segment);
    const status = await safeLstat(current);
    if (!status) {
      if (!create) return false;
      await mkdir(current, { mode: 0o700 });
      continue;
    }
    if (status.isSymbolicLink() || !status.isDirectory()) {
      throw new Error("Unsafe contained directory");
    }
  }
  return true;
}

function requireRelativeMarkdownPath(value: string): string {
  if (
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
    throw new Error("Invalid Markdown path");
  }
  return value;
}

function assertAbsoluteNonRoot(value: string, label: string): string {
  if (!path.isAbsolute(value) || path.parse(value).root === path.resolve(value)) {
    throw new Error(`${label} must be an absolute non-root path`);
  }
  return path.resolve(value);
}

function requireTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 300_000) {
    throw new Error("gbrain adapter timeout must be between 1 and 300000ms");
  }
  return value;
}

function sha256(value: string): Sha256Checksum {
  return `sha256:${new Bun.CryptoHasher("sha256").update(value).digest("hex")}`;
}

async function atomicWriteText(filePath: string, content: string): Promise<void> {
  const temporaryPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temporaryPath, filePath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  return atomicWriteText(filePath, `${JSON.stringify(value, null, 2)}\n`);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function safeRequiredOffset(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0;
}
