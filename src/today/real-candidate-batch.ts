import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { captureText } from "../capture/capture-service.ts";
import { projectCanonicalRegistry } from "../domain/canonical-events.ts";
import type { CanonicalId } from "../domain/canonical-identity.ts";
import type { LedgerEvent } from "../domain/event-ledger.ts";
import { containsSecretLikeContent } from "../materialization/markdown-materializer.ts";
import { SQLiteEventLedger } from "../storage/sqlite-event-ledger.ts";
import type {
  ForgottenTodayCandidate,
  GapTodayCandidate,
  TodayBriefCandidate,
  TodayCardBudget,
} from "./today-brief.ts";
import { loadTodayRuntimeInput, type TodayRuntimeInputFile } from "./today-runtime-input.ts";

interface RealTodayCandidateSourceBase {
  readonly key: string;
  readonly sourcePath: string;
  readonly sourceSha256: string;
  readonly title: string;
  readonly evidence: string;
}

export interface RealTodayForgottenSource extends RealTodayCandidateSourceBase {
  readonly category: "forgotten";
  readonly remindAt: string;
}

export interface RealTodayGapSource extends RealTodayCandidateSourceBase {
  readonly category: "gap";
}

export type RealTodayCandidateSource = RealTodayForgottenSource | RealTodayGapSource;

export interface RealTodayCandidateBatch {
  readonly schemaVersion: "osborn-real-today-candidate-batch-v1";
  readonly batchId: string;
  readonly cardBudget: TodayCardBudget;
  readonly candidates: readonly RealTodayCandidateSource[];
}

export interface ProvisionRealTodayCandidateBatchOptions {
  readonly runtimeDirectory: string;
  readonly vaultRoot: string;
  readonly inputPath: string;
  readonly batch: RealTodayCandidateBatch;
  readonly now?: () => string;
}

export interface ProvisionRealTodayCandidateBatchResult {
  readonly captured: number;
  readonly duplicates: number;
  readonly totalCandidates: number;
  readonly sourceEventOffset: number;
}

interface VerifiedSource {
  readonly candidate: RealTodayCandidateSource;
  readonly sourceUrl: string;
}

const keyPattern = /^[a-z0-9][a-z0-9-]{0,79}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const maximumSourceBytes = 1024 * 1024;

export async function provisionRealTodayCandidateBatch(
  options: ProvisionRealTodayCandidateBatchOptions,
): Promise<ProvisionRealTodayCandidateBatchResult> {
  const runtimeDirectory = validateAbsoluteNonRoot(options.runtimeDirectory, "runtime directory");
  const vaultRoot = validateAbsoluteNonRoot(options.vaultRoot, "vault root");
  const inputPath = validateInputPath(options.inputPath, runtimeDirectory);
  validateBatch(options.batch);
  const occurredAt = (options.now ?? (() => new Date().toISOString()))();
  if (!timestampPattern.test(occurredAt) || !Number.isFinite(Date.parse(occurredAt))) {
    throw new Error("Real Today candidate batch timestamp is invalid.");
  }

  const verifiedSources = await verifyEverySource(vaultRoot, options.batch.candidates);
  const existingInput = await loadTodayRuntimeInput(inputPath, occurredAt);
  let captured = 0;
  let duplicates = 0;
  const captures = new Map<string, Awaited<ReturnType<typeof captureText>>>();
  for (const source of verifiedSources) {
    const result = await captureText({
      runtimeDirectory,
      title: source.candidate.title,
      text: [
        source.candidate.evidence,
        `Reviewed source: ${source.sourceUrl}`,
        `Pinned source SHA-256: ${source.candidate.sourceSha256}`,
      ].join("\n\n"),
      sensitivity: "internal",
      idempotencyKey: `real-today:${options.batch.batchId}:${source.candidate.key}`,
      now: () => occurredAt,
    });
    captures.set(source.candidate.key, result);
    if (result.status === "captured") captured++;
    else duplicates++;
  }

  const ledger = new SQLiteEventLedger({ path: path.join(runtimeDirectory, "ledger.sqlite") });
  let events: readonly LedgerEvent[];
  let sourceEventOffset: number;
  try {
    events = await readAllEvents(ledger);
    sourceEventOffset = (await ledger.getHead()).last_offset;
  } finally {
    ledger.close();
  }
  const eventsById = new Map(events.map((event) => [event.event_id, event]));
  const registry = projectCanonicalRegistry(events);
  const batchCandidates = verifiedSources.map((source) => {
    const capture = captures.get(source.candidate.key);
    if (!capture) throw new Error("Real Today capture result is missing.");
    const event = eventsById.get(capture.capture_event_id);
    if (!event) throw new Error("Real Today capture event is missing from the ledger.");
    return toTodayCandidate(source, capture.canonical_id, capture.path, event);
  });
  const batchIds = new Set(batchCandidates.map((candidate) => candidate.canonicalId));
  const existingCandidates = (existingInput?.candidates ?? []).filter(
    (candidate) => !batchIds.has(candidate.canonicalId),
  );
  const candidates = [...existingCandidates, ...batchCandidates];
  const authorizedCanonicalIds = [
    ...new Set<CanonicalId>([
      ...(existingInput?.authorizedCanonicalIds ?? []),
      ...batchCandidates.map((candidate) => candidate.canonicalId),
    ]),
  ].sort();
  const snapshot: TodayRuntimeInputFile = {
    schema_version: "osborn-today-runtime-input-v1",
    sourceEventOffset,
    registry,
    authorizedCanonicalIds,
    candidates,
    cardBudget: options.batch.cardBudget,
    ...(existingInput?.sensitiveSourcesEnabled === undefined
      ? {}
      : { sensitiveSourcesEnabled: existingInput.sensitiveSourcesEnabled }),
  };
  await writeAtomicJson(inputPath, snapshot);
  if (!(await loadTodayRuntimeInput(inputPath, occurredAt))) {
    throw new Error("Real Today candidate input disappeared after write.");
  }
  return { captured, duplicates, totalCandidates: candidates.length, sourceEventOffset };
}

function validateBatch(batch: RealTodayCandidateBatch): void {
  if (
    batch.schemaVersion !== "osborn-real-today-candidate-batch-v1" ||
    !keyPattern.test(batch.batchId) ||
    ![1, 2, 3].includes(batch.cardBudget) ||
    batch.candidates.length < 1 ||
    batch.candidates.length > 20
  ) {
    throw new Error("Real Today candidate batch metadata is invalid.");
  }
  const keys = new Set<string>();
  const paths = new Set<string>();
  for (const candidate of batch.candidates) {
    if (
      !keyPattern.test(candidate.key) ||
      keys.has(candidate.key) ||
      !isSafeRelativeMarkdownPath(candidate.sourcePath) ||
      paths.has(candidate.sourcePath) ||
      !sha256Pattern.test(candidate.sourceSha256) ||
      candidate.title.trim() !== candidate.title ||
      candidate.title.length < 1 ||
      candidate.title.length > 200 ||
      candidate.evidence.trim() !== candidate.evidence ||
      candidate.evidence.length < 1 ||
      candidate.evidence.length > 2_000 ||
      (candidate.category !== "forgotten" && candidate.category !== "gap") ||
      containsSecretLikeContent(
        `${candidate.title}\n${candidate.evidence}\n${candidate.sourcePath}`,
      ) ||
      (candidate.category === "forgotten" && !isValidDate(candidate.remindAt))
    ) {
      throw new Error("Real Today candidate entry is invalid.");
    }
    keys.add(candidate.key);
    paths.add(candidate.sourcePath);
  }
}

async function verifyEverySource(
  vaultRoot: string,
  candidates: readonly RealTodayCandidateSource[],
): Promise<readonly VerifiedSource[]> {
  const rootMetadata = await lstat(vaultRoot);
  if (rootMetadata.isSymbolicLink() || !rootMetadata.isDirectory()) {
    throw new Error("Real Today vault root must be a regular directory.");
  }
  const resolvedRoot = await realpath(vaultRoot);
  return Promise.all(
    candidates.map(async (candidate) => {
      const sourcePath = path.join(resolvedRoot, candidate.sourcePath);
      const resolvedSource = await realpath(sourcePath);
      const relative = path.relative(resolvedRoot, resolvedSource);
      if (
        relative.startsWith("..") ||
        path.isAbsolute(relative) ||
        relative !== candidate.sourcePath
      ) {
        throw new Error("Real Today source escaped its pinned Vault path.");
      }
      const metadata = await lstat(sourcePath);
      if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size > maximumSourceBytes) {
        throw new Error("Real Today source must be a bounded regular file.");
      }
      const content = await readFile(sourcePath);
      const digest = new Bun.CryptoHasher("sha256").update(content).digest("hex");
      if (digest !== candidate.sourceSha256) {
        throw new Error(`Real Today source hash drifted for ${candidate.key}.`);
      }
      return { candidate, sourceUrl: `vault://${candidate.sourcePath}` };
    }),
  );
}

function toTodayCandidate(
  source: VerifiedSource,
  canonicalId: CanonicalId,
  canonicalPath: string,
  event: LedgerEvent,
): TodayBriefCandidate {
  const provenance = [
    {
      sourceEventId: event.event_id,
      sourceUrl: source.sourceUrl,
      capturedAt: event.occurred_at,
    },
  ];
  if (source.candidate.category === "forgotten") {
    const candidate: ForgottenTodayCandidate = {
      canonicalId,
      title: source.candidate.title,
      path: canonicalPath,
      sensitivity: "internal",
      provenance,
      category: "forgotten",
      kind: "explicit_reminder",
      remindAt: source.candidate.remindAt,
    };
    return candidate;
  }
  const candidate: GapTodayCandidate = {
    canonicalId,
    title: source.candidate.title,
    path: canonicalPath,
    sensitivity: "internal",
    provenance,
    category: "gap",
    kind: "evidence_gap",
    detectedAt: event.occurred_at,
    dueAt: null,
    actionable: true,
    timeCritical: false,
  };
  return candidate;
}

async function readAllEvents(ledger: SQLiteEventLedger): Promise<readonly LedgerEvent[]> {
  const events: LedgerEvent[] = [];
  let offset = 0;
  while (true) {
    const page = await ledger.readAfter(offset, 10_000);
    events.push(...page);
    const last = page.at(-1);
    if (!last || page.length < 10_000) return events;
    offset = last.offset;
  }
}

async function writeAtomicJson(filePath: string, value: TodayRuntimeInputFile): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`,
  );
  const handle = await open(
    temporaryPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    await rename(temporaryPath, filePath);
    await chmod(filePath, 0o600);
    const directory = await open(path.dirname(filePath), constants.O_RDONLY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

function validateAbsoluteNonRoot(value: string, label: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new Error(`Real Today ${label} must be absolute.`);
  }
  const normalized = path.normalize(value);
  if (path.parse(normalized).root === normalized) {
    throw new Error(`Real Today ${label} must not be root.`);
  }
  return normalized;
}

function validateInputPath(value: string, runtimeDirectory: string): string {
  const normalized = validateAbsoluteNonRoot(value, "input path");
  const relative = path.relative(runtimeDirectory, normalized);
  if (relative.startsWith("..") || path.isAbsolute(relative) || relative === "") {
    throw new Error("Real Today input path must be inside the runtime directory.");
  }
  return normalized;
}

function isSafeRelativeMarkdownPath(value: string): boolean {
  return (
    typeof value === "string" &&
    !path.isAbsolute(value) &&
    !value.includes("\\") &&
    value.endsWith(".md") &&
    value === path.normalize(value) &&
    !value.split("/").includes("..")
  );
}

function isValidDate(value: string): boolean {
  if (!datePattern.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
