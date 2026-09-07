import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";

import {
  type CanonicalId,
  type CanonicalRegistry,
  parseCanonicalId,
} from "../domain/canonical-identity.ts";
import type {
  EventId,
  JsonObject,
  JsonValue,
  LedgerEvent,
  Sha256Checksum,
} from "../domain/event-ledger.ts";
import {
  type CanonicalContentSnapshot,
  type CanonicalContentType,
  type ContentConfidence,
  type ContentMaturity,
  containsSecretLikeContent,
  materializeCanonicalMarkdown,
  type ReviewState,
} from "../materialization/markdown-materializer.ts";
import type { ProviderPolicy, Sensitivity } from "../security/provider-policy.ts";
import { SQLiteCanonicalRegistryProjection } from "../storage/sqlite-canonical-registry.ts";
import { SQLiteEventLedger } from "../storage/sqlite-event-ledger.ts";

export interface CaptureTextOptions {
  readonly runtimeDirectory: string;
  readonly text: string;
  readonly title?: string;
  readonly sensitivity?: Sensitivity;
  readonly idempotencyKey?: string;
  readonly now?: () => string;
  readonly canonicalIdFactory?: () => CanonicalId;
}

export interface CaptureResult {
  readonly status: "captured" | "duplicate";
  readonly canonical_id: CanonicalId;
  readonly capture_event_id: EventId;
  readonly canonical_event_id: EventId;
  readonly path: string;
  readonly sensitivity: "internal";
  readonly source_event_offset: number;
  readonly registry_checksum: Sha256Checksum;
}

export type CaptureValidationErrorCode =
  | "empty_text"
  | "invalid_capture_event"
  | "invalid_idempotency_key"
  | "invalid_runtime_directory"
  | "invalid_sensitivity"
  | "invalid_title"
  | "secret_like_content";

export class CaptureValidationError extends Error {
  constructor(
    readonly code: CaptureValidationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CaptureValidationError";
  }
}

interface CapturePlan {
  readonly text: string;
  readonly title: string;
  readonly sensitivity: "internal";
  readonly idempotencyKey: string;
  readonly occurredAt: string;
}

interface DecodedCapture {
  readonly canonicalId: CanonicalId;
  readonly objectType: CanonicalContentType;
  readonly path: string;
  readonly slug: string;
  readonly title: string;
  readonly text: string;
  readonly maturity: ContentMaturity;
  readonly reviewState: ReviewState;
  readonly confidence: ContentConfidence;
  readonly sensitivity: "internal";
  readonly providerPolicy: ProviderPolicy;
}

const idempotencyPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const capturePayloadKeys = [
  "body",
  "canonical_id",
  "confidence",
  "maturity",
  "object_type",
  "path",
  "provider_policy",
  "review_state",
  "sensitivity",
  "slug",
  "title",
] as const;
const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export async function captureText(options: CaptureTextOptions): Promise<CaptureResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const plan = createCapturePlan(options, now());
  const runtimeDirectory = await prepareRuntimeDirectory(options.runtimeDirectory);
  const ledger = new SQLiteEventLedger({ path: path.join(runtimeDirectory, "ledger.sqlite"), now });
  let registryProjection: SQLiteCanonicalRegistryProjection | null = null;
  try {
    const existing = await ledger.getByIdempotencyKey(plan.idempotencyKey);
    const proposedCanonicalId = existing
      ? decodeCaptureEvent(existing).canonicalId
      : parseCanonicalId((options.canonicalIdFactory ?? createCanonicalId)());
    const proposedPath = buildCapturePath(plan.title, proposedCanonicalId);
    const captureResult = await ledger.append({
      event_type: "capture.received",
      aggregate_type: "canonical",
      aggregate_id: proposedCanonicalId,
      occurred_at: plan.occurredAt,
      actor: { actor_type: "user", actor_id: "brain-cli" },
      idempotency_key: plan.idempotencyKey,
      causation_event_id: null,
      correlation_id: `cor_capture_${sha256Hex(plan.idempotencyKey).slice(0, 24)}`,
      payload: {
        canonical_id: proposedCanonicalId,
        object_type: "source",
        path: proposedPath,
        slug: proposedPath.slice(0, -3),
        title: plan.title,
        body: plan.text,
        maturity: "seed",
        review_state: "not_reviewed",
        confidence: "low",
        sensitivity: plan.sensitivity,
        provider_policy: "local_only",
      },
    });
    const captured = decodeCaptureEvent(captureResult.event);
    const canonicalResult = await ledger.append({
      event_type: "canonical.created",
      aggregate_type: "canonical",
      aggregate_id: captured.canonicalId,
      occurred_at: captureResult.event.occurred_at,
      actor: { actor_type: "system", actor_id: "capture-service" },
      idempotency_key: `canonical:create:${captured.canonicalId}`,
      causation_event_id: captureResult.event.event_id,
      correlation_id: captureResult.event.correlation_id,
      payload: {
        canonical_id: captured.canonicalId,
        object_type: captured.objectType,
        path: captured.path,
        slug: captured.slug,
      },
    });

    registryProjection = new SQLiteCanonicalRegistryProjection({
      path: path.join(runtimeDirectory, "registry.sqlite"),
    });
    const checkpoint = await registryProjection.rebuild(ledger);
    const registry = registryProjection.readRegistry();
    const events = await readAllEvents(ledger);
    const contents = projectCaptureContents(events, registry);
    const manifest = await materializeCanonicalMarkdown({
      outputRoot: path.join(runtimeDirectory, "markdown"),
      rawSourceRoots: [],
      registry,
      contents,
      sourceEventOffset: checkpoint.last_offset,
      sensitiveSourcesEnabled: false,
    });
    const canonicalObject = registry.objects.find(
      (object) => object.canonicalId === captured.canonicalId,
    );
    if (!canonicalObject?.currentPath) {
      throw new CaptureValidationError(
        "invalid_capture_event",
        "Captured canonical object is missing from the rebuilt registry.",
      );
    }
    return {
      status: captureResult.status === "appended" ? "captured" : "duplicate",
      canonical_id: captured.canonicalId,
      capture_event_id: captureResult.event.event_id,
      canonical_event_id: canonicalResult.event.event_id,
      path: canonicalObject.currentPath,
      sensitivity: "internal",
      source_event_offset: checkpoint.last_offset,
      registry_checksum: manifest.registry_checksum,
    };
  } finally {
    registryProjection?.close();
    ledger.close();
  }
}

function createCapturePlan(options: CaptureTextOptions, occurredAt: string): CapturePlan {
  assertRuntimePath(options.runtimeDirectory);
  const text = normalizeText(options.text);
  const title = normalizeTitle(options.title, text);
  const sensitivity = options.sensitivity ?? "internal";
  if (sensitivity !== "internal") {
    throw new CaptureValidationError(
      "invalid_sensitivity",
      "Only internal capture is enabled in P0; public, sensitive, and restricted input is rejected.",
    );
  }
  if (!timestampPattern.test(occurredAt) || !Number.isFinite(Date.parse(occurredAt))) {
    throw new CaptureValidationError("invalid_capture_event", "Capture timestamp is invalid.");
  }
  if (containsSecretLikeContent(`${title}\n${text}`)) {
    throw new CaptureValidationError(
      "secret_like_content",
      "Capture contains secret-like content and was rejected before persistence.",
    );
  }
  const idempotencyKey =
    options.idempotencyKey ??
    `capture:sha256:${sha256Hex(JSON.stringify({ sensitivity, text, title }))}`;
  if (!idempotencyPattern.test(idempotencyKey)) {
    throw new CaptureValidationError(
      "invalid_idempotency_key",
      "Capture idempotency key has an invalid shape.",
    );
  }
  return { text, title, sensitivity, idempotencyKey, occurredAt };
}

function normalizeText(value: string): string {
  if (typeof value !== "string") {
    throw new CaptureValidationError("empty_text", "Capture text must be a string.");
  }
  const normalized = value.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
  if (normalized.length === 0) {
    throw new CaptureValidationError("empty_text", "Capture text must not be empty.");
  }
  if (normalized.length > 100_000 || normalized.includes("\u0000")) {
    throw new CaptureValidationError("empty_text", "Capture text is invalid or too large.");
  }
  return normalized;
}

function normalizeTitle(value: string | undefined, text: string): string {
  const derived = text.split("\n").find((line) => line.trim().length > 0) ?? "Untitled capture";
  const title = (value ?? derived).replaceAll("\r", " ").replaceAll("\n", " ").trim();
  if (title.length < 1 || title.length > 200 || title.includes("\u0000")) {
    throw new CaptureValidationError("invalid_title", "Capture title must be 1 to 200 characters.");
  }
  return title;
}

function buildCapturePath(title: string, canonicalId: CanonicalId): string {
  const slug = title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `inbox/${slug || "capture"}-${canonicalId.slice(-8).toLowerCase()}.md`;
}

function decodeCaptureEvent(event: LedgerEvent): DecodedCapture {
  if (
    event.event_type !== "capture.received" ||
    event.aggregate_type !== "canonical" ||
    Object.keys(event.payload).sort().join("\u0000") !==
      [...capturePayloadKeys].sort().join("\u0000")
  ) {
    throw new CaptureValidationError(
      "invalid_capture_event",
      "Stored capture event has an invalid envelope or payload shape.",
    );
  }
  const canonicalId = parseCanonicalId(requirePayloadString(event.payload, "canonical_id"));
  if (canonicalId !== event.aggregate_id) {
    throw new CaptureValidationError(
      "invalid_capture_event",
      "Stored capture aggregate does not match its canonical identity.",
    );
  }
  const objectType = requirePayloadString(event.payload, "object_type");
  const maturity = requirePayloadString(event.payload, "maturity");
  const reviewState = requirePayloadString(event.payload, "review_state");
  const confidence = requirePayloadString(event.payload, "confidence");
  const sensitivity = requirePayloadString(event.payload, "sensitivity");
  const providerPolicy = requirePayloadString(event.payload, "provider_policy");
  if (
    objectType !== "source" ||
    maturity !== "seed" ||
    reviewState !== "not_reviewed" ||
    confidence !== "low" ||
    sensitivity !== "internal" ||
    providerPolicy !== "local_only"
  ) {
    throw new CaptureValidationError(
      "invalid_capture_event",
      "Stored capture policy or content classification is invalid.",
    );
  }
  return {
    canonicalId,
    objectType,
    path: requirePayloadString(event.payload, "path"),
    slug: requirePayloadString(event.payload, "slug"),
    title: requirePayloadString(event.payload, "title"),
    text: requirePayloadString(event.payload, "body"),
    maturity,
    reviewState,
    confidence,
    sensitivity,
    providerPolicy,
  };
}

function projectCaptureContents(
  events: readonly LedgerEvent[],
  registry: CanonicalRegistry,
): CanonicalContentSnapshot[] {
  const registryIds = new Set(registry.objects.map((object) => object.canonicalId));
  const contents = new Map<CanonicalId, CanonicalContentSnapshot>();
  for (const event of events) {
    if (event.event_type !== "capture.received") continue;
    const capture = decodeCaptureEvent(event);
    if (!registryIds.has(capture.canonicalId)) continue;
    if (contents.has(capture.canonicalId)) {
      throw new CaptureValidationError(
        "invalid_capture_event",
        `Canonical capture ${capture.canonicalId} appears more than once.`,
      );
    }
    contents.set(capture.canonicalId, {
      canonicalId: capture.canonicalId,
      objectType: capture.objectType,
      title: capture.title,
      maturity: capture.maturity,
      reviewState: capture.reviewState,
      confidence: capture.confidence,
      sensitivity: capture.sensitivity,
      providerPolicy: capture.providerPolicy,
      createdAt: event.occurred_at,
      provenance: [
        {
          sourceEventId: event.event_id,
          channel: "manual",
          sourceUrl: `capture://cli/${event.event_id}`,
          capturedAt: event.occurred_at,
        },
      ],
      related: [],
      body: `# ${capture.title}\n\n${capture.text}`,
    });
  }
  return [...contents.values()].sort((left, right) =>
    left.canonicalId < right.canonicalId ? -1 : left.canonicalId > right.canonicalId ? 1 : 0,
  );
}

async function readAllEvents(ledger: SQLiteEventLedger): Promise<LedgerEvent[]> {
  const head = await ledger.getHead();
  const events: LedgerEvent[] = [];
  let offset = 0;
  while (offset < head.last_offset) {
    const batch = await ledger.readAfter(offset, Math.min(1_000, head.last_offset - offset));
    if (batch.length === 0) {
      throw new CaptureValidationError(
        "invalid_capture_event",
        "Ledger ended before the capture projection checkpoint.",
      );
    }
    events.push(...batch);
    offset = events.at(-1)?.offset ?? offset;
  }
  return events;
}

async function prepareRuntimeDirectory(runtimeDirectoryInput: string): Promise<string> {
  const runtimeDirectory = path.resolve(runtimeDirectoryInput);
  const existing = await safeLstat(runtimeDirectory);
  if (existing?.isSymbolicLink() || (existing && !existing.isDirectory())) {
    throw new CaptureValidationError(
      "invalid_runtime_directory",
      "Capture runtime directory must be a real directory, not a file or symlink.",
    );
  }
  await mkdir(runtimeDirectory, { recursive: true, mode: 0o700 });
  return realpath(runtimeDirectory);
}

function assertRuntimePath(runtimeDirectory: string): void {
  if (
    typeof runtimeDirectory !== "string" ||
    !path.isAbsolute(runtimeDirectory) ||
    path.parse(runtimeDirectory).root === path.resolve(runtimeDirectory)
  ) {
    throw new CaptureValidationError(
      "invalid_runtime_directory",
      "Capture runtime directory must be an absolute non-root path.",
    );
  }
}

function requirePayloadString(payload: JsonObject, key: string): string {
  const value: JsonValue | undefined = payload[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new CaptureValidationError(
      "invalid_capture_event",
      `Stored capture field ${key} is invalid.`,
    );
  }
  return value;
}

function createCanonicalId(): CanonicalId {
  let remaining = Date.now();
  let timePart = "";
  for (let index = 0; index < 10; index++) {
    timePart = crockford[remaining % 32] + timePart;
    remaining = Math.floor(remaining / 32);
  }
  const random = crypto.getRandomValues(new Uint8Array(16));
  const randomPart = [...random].map((value) => crockford[value & 31]).join("");
  return parseCanonicalId(`cnt_${timePart}${randomPart}`);
}

function sha256Hex(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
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
