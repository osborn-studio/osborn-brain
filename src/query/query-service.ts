import {
  type CanonicalId,
  type CanonicalObject,
  type CanonicalRegistry,
  parseCanonicalId,
  validateCanonicalRegistry,
} from "../domain/canonical-identity.ts";
import type {
  GbrainAdapter,
  GbrainQueryResult,
  GbrainQueryState,
  GbrainSearchHit,
} from "../integrations/gbrain-adapter.ts";
import {
  type CanonicalContentSnapshot,
  renderCanonicalMarkdown,
} from "../materialization/markdown-materializer.ts";
import { validateContentPolicy } from "../security/provider-policy.ts";
import { planDeterministicKeywordQuery } from "./query-planner.ts";

export type OsbornAnswerState = "abstained" | "partial" | "supported";
export type CitationSupport = "conflicting" | "contextual" | "direct";

export interface OsbornQueryCitation {
  readonly canonical_id: CanonicalId;
  readonly path: string;
  readonly event_time: string;
  readonly mention_time: string;
  readonly anchor: string;
  readonly support: CitationSupport;
}

export interface OsbornQuerySnapshotInput {
  readonly contentCommit: string;
  readonly eventOffset: number;
  readonly projectionBuiltAt: string;
}

export interface OsbornQuerySnapshot {
  readonly content_commit: string;
  readonly event_offset: number;
  readonly projection_built_at: string;
}

export interface OsbornQueryResponse {
  readonly answer: string;
  readonly answer_state: OsbornAnswerState;
  readonly citations: readonly OsbornQueryCitation[];
  readonly gaps: readonly string[];
  readonly snapshot: OsbornQuerySnapshot;
  readonly trace_id: string;
}

export interface OsbornQueryServiceRequest {
  readonly question: string;
  readonly registry: CanonicalRegistry;
  readonly contents: readonly CanonicalContentSnapshot[];
  readonly authorizedCanonicalIds: readonly CanonicalId[];
  readonly snapshot: OsbornQuerySnapshotInput;
  readonly traceId: string;
  readonly maxCitations?: number;
  readonly minimumEvidenceCount?: number;
}

export interface OsbornQueryServiceOptions {
  readonly adapter: GbrainAdapter;
  readonly sensitiveSourcesEnabled?: boolean;
}

export type OsbornQueryValidationErrorCode =
  | "invalid_authorization"
  | "invalid_content_snapshot"
  | "invalid_limits"
  | "invalid_question"
  | "invalid_snapshot"
  | "invalid_trace_id";

export class OsbornQueryValidationError extends Error {
  constructor(
    readonly code: OsbornQueryValidationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OsbornQueryValidationError";
  }
}

interface ValidatedRequest {
  readonly authorizedIds: ReadonlySet<CanonicalId>;
  readonly contentById: ReadonlyMap<CanonicalId, CanonicalContentSnapshot>;
  readonly maxCitations: number;
  readonly minimumEvidenceCount: number;
  readonly registry: CanonicalRegistry;
}

interface LocatedEvidence {
  readonly citation: OsbornQueryCitation;
  readonly excerpt: string;
}

const traceIdPattern = /^trc_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const commitPattern = /^[0-9a-f]{40}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_CONTENT_SNAPSHOTS = 10_000;
const MAX_ANSWER_EVIDENCE = 12;

export class OsbornQueryService {
  readonly #adapter: GbrainAdapter;
  readonly #sensitiveSourcesEnabled: boolean;

  constructor(options: OsbornQueryServiceOptions) {
    if (!options || typeof options.adapter?.query !== "function") {
      throw new OsbornQueryValidationError(
        "invalid_snapshot",
        "OSBORN Query Service requires a gbrain adapter.",
      );
    }
    this.#adapter = options.adapter;
    this.#sensitiveSourcesEnabled = options.sensitiveSourcesEnabled === true;
  }

  async query(request: OsbornQueryServiceRequest): Promise<OsbornQueryResponse> {
    const validated = validateRequest(request);
    const base = responseBase(request);
    let retrieval: GbrainQueryResult;
    try {
      retrieval = await this.#adapter.query({
        query: planDeterministicKeywordQuery(request.question),
        limit: validated.maxCitations,
        requiredEventOffset: request.snapshot.eventOffset,
        registry: validated.registry,
      });
    } catch {
      return abstained(base, [gapForAdapterState("error")]);
    }
    if (retrieval.state !== "ok") {
      return abstained(base, [gapForAdapterState(retrieval.state)]);
    }
    if (
      retrieval.required_event_offset !== request.snapshot.eventOffset ||
      retrieval.projection_offset === null ||
      retrieval.projection_offset < request.snapshot.eventOffset ||
      retrieval.hits.some((hit) => hit.source_event_offset !== retrieval.projection_offset)
    ) {
      return abstained(base, [gapForAdapterState("stale")]);
    }

    const objects = new Map(
      validated.registry.objects.map((object) => [object.canonicalId, object]),
    );
    const evidence: LocatedEvidence[] = [];
    const seenCanonicalIds = new Set<CanonicalId>();
    const gaps: string[] = [];
    let omittedByPolicy = false;
    let unlocatableEvidence = false;

    for (const hit of retrieval.hits.slice(0, validated.maxCitations)) {
      if (seenCanonicalIds.has(hit.canonical_id)) continue;
      seenCanonicalIds.add(hit.canonical_id);
      const object = objects.get(hit.canonical_id);
      const snapshot = validated.contentById.get(hit.canonical_id);
      if (
        !validated.authorizedIds.has(hit.canonical_id) ||
        !isActiveHit(object, hit) ||
        !snapshot ||
        snapshot.sensitivity === "restricted" ||
        (snapshot.sensitivity === "sensitive" && !this.#sensitiveSourcesEnabled)
      ) {
        omittedByPolicy = true;
        continue;
      }
      const located = locateEvidence(object, snapshot, hit);
      if (!located) {
        unlocatableEvidence = true;
        continue;
      }
      evidence.push(located);
    }

    if (omittedByPolicy) {
      addGap(
        gaps,
        "One or more matching sources were omitted by authorization, sensitivity, or lifecycle policy.",
      );
    }
    if (unlocatableEvidence) {
      addGap(
        gaps,
        "One or more matches lacked an exact source line anchor and were omitted; rebuild the projection.",
      );
    }
    if (evidence.length === 0) {
      addGap(
        gaps,
        "No authorized, locatable evidence supports this query; refine the question or repair the projection.",
      );
      return abstained(base, gaps);
    }
    if (evidence.length < validated.minimumEvidenceCount) {
      addGap(
        gaps,
        `Located evidence is below the declared minimum of ${validated.minimumEvidenceCount}; treat the answer as incomplete.`,
      );
    }

    return {
      ...base,
      answer: evidence
        .slice(0, MAX_ANSWER_EVIDENCE)
        .map((item, index) => `[${index + 1}] ${item.excerpt}`)
        .join("\n\n"),
      answer_state:
        gaps.length === 0 && evidence.length >= validated.minimumEvidenceCount
          ? "supported"
          : "partial",
      citations: evidence.map((item) => item.citation),
      gaps,
    };
  }
}

function validateRequest(request: OsbornQueryServiceRequest): ValidatedRequest {
  if (
    !request ||
    typeof request.question !== "string" ||
    request.question.trim() !== request.question ||
    request.question.length < 1 ||
    request.question.length > 2_000 ||
    request.question.includes("\u0000")
  ) {
    throw new OsbornQueryValidationError(
      "invalid_question",
      "Query question must be 1 to 2000 trimmed characters.",
    );
  }
  if (typeof request.traceId !== "string" || !traceIdPattern.test(request.traceId)) {
    throw new OsbornQueryValidationError("invalid_trace_id", "Query trace ID is invalid.");
  }
  if (
    !request.snapshot ||
    !commitPattern.test(request.snapshot.contentCommit) ||
    !Number.isSafeInteger(request.snapshot.eventOffset) ||
    request.snapshot.eventOffset < 0 ||
    !isTimestamp(request.snapshot.projectionBuiltAt)
  ) {
    throw new OsbornQueryValidationError("invalid_snapshot", "Query snapshot is invalid.");
  }

  const maxCitations = request.maxCitations ?? 12;
  const minimumEvidenceCount = request.minimumEvidenceCount ?? 1;
  if (
    !Number.isSafeInteger(maxCitations) ||
    maxCitations < 1 ||
    maxCitations > 45 ||
    !Number.isSafeInteger(minimumEvidenceCount) ||
    minimumEvidenceCount < 1 ||
    minimumEvidenceCount > maxCitations
  ) {
    throw new OsbornQueryValidationError("invalid_limits", "Query evidence limits are invalid.");
  }

  const registry = validateCanonicalRegistry(request.registry);
  if (
    !Array.isArray(request.authorizedCanonicalIds) ||
    request.authorizedCanonicalIds.length > MAX_CONTENT_SNAPSHOTS
  ) {
    throw new OsbornQueryValidationError(
      "invalid_authorization",
      "Query authorization set is invalid.",
    );
  }
  let authorizedIds: Set<CanonicalId>;
  try {
    authorizedIds = new Set(
      request.authorizedCanonicalIds.map((canonicalId) => parseCanonicalId(canonicalId)),
    );
  } catch {
    throw new OsbornQueryValidationError(
      "invalid_authorization",
      "Query authorization set contains an invalid canonical ID.",
    );
  }
  if (authorizedIds.size !== request.authorizedCanonicalIds.length) {
    throw new OsbornQueryValidationError(
      "invalid_authorization",
      "Query authorization set contains a duplicate canonical ID.",
    );
  }

  if (!Array.isArray(request.contents) || request.contents.length > MAX_CONTENT_SNAPSHOTS) {
    throw new OsbornQueryValidationError(
      "invalid_content_snapshot",
      "Query content snapshots are invalid.",
    );
  }
  const contentById = new Map<CanonicalId, CanonicalContentSnapshot>();
  try {
    for (const content of request.contents) {
      const canonicalId = parseCanonicalId(content.canonicalId);
      validateContentPolicy({
        sensitivity: content.sensitivity,
        provider_policy: content.providerPolicy,
      });
      if (contentById.has(canonicalId)) throw new Error("duplicate content snapshot");
      contentById.set(canonicalId, content);
    }
  } catch {
    throw new OsbornQueryValidationError(
      "invalid_content_snapshot",
      "Query content snapshots contain invalid identity or policy metadata.",
    );
  }

  return { authorizedIds, contentById, maxCitations, minimumEvidenceCount, registry };
}

function isActiveHit(
  object: CanonicalObject | undefined,
  hit: GbrainSearchHit,
): object is CanonicalObject {
  return object?.lifecycle === "active" && object.currentPath === hit.path;
}

function locateEvidence(
  object: CanonicalObject,
  snapshot: CanonicalContentSnapshot,
  hit: GbrainSearchHit,
): LocatedEvidence | null {
  const excerpt = normalizeExcerpt(hit.excerpt);
  if (!excerpt) return null;
  let rendered: string;
  try {
    rendered = renderCanonicalMarkdown(object, snapshot);
  } catch {
    return null;
  }
  const anchor = locateLineSpan(rendered, excerpt);
  if (!anchor) return null;
  const mentionTime = [...snapshot.provenance]
    .map((source) => source.capturedAt)
    .sort(compareText)
    .at(-1);
  if (!mentionTime) return null;
  return {
    excerpt,
    citation: {
      canonical_id: object.canonicalId,
      path: hit.path,
      event_time: snapshot.effectiveDate ?? object.updatedAt,
      mention_time: mentionTime,
      anchor,
      support: "direct",
    },
  };
}

function normalizeExcerpt(value: string): string | null {
  if (typeof value !== "string" || value.includes("\u0000")) return null;
  const normalized = value.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
  return normalized.length > 0 && normalized.length <= 2_000 ? normalized : null;
}

function locateLineSpan(document: string, excerpt: string): string | null {
  const offset = document.indexOf(excerpt);
  if (offset < 0) return null;
  const startLine = 1 + countNewlines(document.slice(0, offset));
  const endLine = startLine + countNewlines(excerpt);
  return `L${startLine}-L${endLine}`;
}

function countNewlines(value: string): number {
  let count = 0;
  for (const character of value) if (character === "\n") count++;
  return count;
}

function responseBase(
  request: OsbornQueryServiceRequest,
): Pick<OsbornQueryResponse, "snapshot" | "trace_id"> {
  return {
    snapshot: {
      content_commit: request.snapshot.contentCommit,
      event_offset: request.snapshot.eventOffset,
      projection_built_at: request.snapshot.projectionBuiltAt,
    },
    trace_id: request.traceId,
  };
}

function abstained(
  base: Pick<OsbornQueryResponse, "snapshot" | "trace_id">,
  gaps: readonly string[],
): OsbornQueryResponse {
  return {
    ...base,
    answer: "",
    answer_state: "abstained",
    citations: [],
    gaps,
  };
}

function gapForAdapterState(state: Exclude<GbrainQueryState, "ok"> | "error"): string {
  const gaps: Record<Exclude<GbrainQueryState, "ok">, string> = {
    disconnected: "The retrieval projection is disconnected; build it before answering.",
    error: "The retrieval projection failed; inspect the trace and repair it before answering.",
    mapping_error:
      "The retrieval projection has a canonical mapping error; rebuild it before answering.",
    stale: "The retrieval projection is stale; rebuild it before answering.",
    timeout: "The retrieval query timed out; retry or inspect the trace before answering.",
  };
  return gaps[state];
}

function addGap(gaps: string[], value: string): void {
  if (!gaps.includes(value)) gaps.push(value);
}

function isTimestamp(value: string): boolean {
  return timestampPattern.test(value) && Number.isFinite(Date.parse(value));
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
