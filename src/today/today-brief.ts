import {
  type CanonicalId,
  type CanonicalRegistry,
  parseCanonicalId,
  validateCanonicalRegistry,
} from "../domain/canonical-identity.ts";
import { parseEventId } from "../domain/event-ledger.ts";
import { containsSecretLikeContent } from "../materialization/markdown-materializer.ts";
import { SENSITIVITIES, type Sensitivity } from "../security/provider-policy.ts";
import { TODAY_ACTIONS, type TodayCandidateProvenanceInput } from "./today-candidate.ts";

export const TODAY_CATEGORIES = ["forgotten", "contradiction", "gap"] as const;
export type TodayCategory = (typeof TODAY_CATEGORIES)[number];
export type TodaySeverity = "critical" | "high" | "low" | "medium";
export type TodayCardBudget = 0 | 1 | 2 | 3;

interface TodayBriefCandidateBase {
  readonly canonicalId: CanonicalId;
  readonly title: string;
  readonly path: string;
  readonly sensitivity: Sensitivity;
  readonly provenance: readonly TodayCandidateProvenanceInput[];
}

export interface ForgottenTodayCandidate extends TodayBriefCandidateBase {
  readonly category: "forgotten";
  readonly kind: "explicit_reminder";
  readonly remindAt: string;
}

export interface ContradictionTodayCandidate extends TodayBriefCandidateBase {
  readonly category: "contradiction";
  readonly kind: "verified_contradiction";
  readonly detectedAt: string;
  readonly severity: TodaySeverity;
  readonly verified: boolean;
}

export interface GapTodayCandidate extends TodayBriefCandidateBase {
  readonly category: "gap";
  readonly kind: "evidence_gap";
  readonly detectedAt: string;
  readonly dueAt: string | null;
  readonly actionable: boolean;
  readonly timeCritical: boolean;
}

export type TodayBriefCandidate =
  | ForgottenTodayCandidate
  | ContradictionTodayCandidate
  | GapTodayCandidate;

export interface TodayBriefInput {
  readonly now: string;
  readonly sourceEventOffset: number;
  readonly registry: CanonicalRegistry;
  readonly authorizedCanonicalIds: readonly CanonicalId[];
  readonly candidates: readonly TodayBriefCandidate[];
  readonly cardBudget: TodayCardBudget;
  readonly sensitiveSourcesEnabled?: boolean;
}

export interface TodayBriefCard {
  readonly card_id: string;
  readonly canonical_id: CanonicalId;
  readonly category: TodayCategory;
  readonly kind: TodayBriefCandidate["kind"];
  readonly title: string;
  readonly path: string;
  readonly trigger_at: string;
  readonly severity: TodaySeverity | null;
  readonly time_critical: boolean;
  readonly reason: {
    readonly code: "actionable_evidence_gap" | "explicit_reminder_due" | "verified_contradiction";
    readonly detail: string;
    readonly priority_tier: number;
    readonly window_start: string;
    readonly window_end: string;
  };
  readonly provenance: readonly {
    readonly source_event_id: string;
    readonly source_url: string;
    readonly captured_at: string;
  }[];
  readonly actions: typeof TODAY_ACTIONS;
}

type CategoryCounts = Partial<Record<TodayCategory, number>>;

export interface TodayBriefResult {
  readonly schema_version: "osborn-today-brief-v1";
  readonly state: "brief" | "empty";
  readonly cards: readonly TodayBriefCard[];
  readonly source_event_offset: number;
  readonly generated_at: string;
  readonly empty_message: "今天没有值得打扰你的内容" | null;
  readonly decision: {
    readonly budget: TodayCardBudget;
    readonly eligible: number;
    readonly selected: number;
    readonly omitted_by_category_limit: CategoryCounts;
    readonly omitted_by_budget: CategoryCounts;
    readonly displacements: readonly {
      readonly selected_card_id: string;
      readonly displaced_category: "forgotten";
      readonly reason_code:
        | "high_severity_contradiction_before_forgotten"
        | "time_critical_gap_before_forgotten";
    }[];
  };
}

export interface TodayBriefGenerationOptions {
  readonly excludedCardIds?: ReadonlySet<string>;
}

export class TodayBriefValidationError extends Error {
  constructor(
    readonly code:
      | "invalid_authorization"
      | "invalid_budget"
      | "invalid_candidate"
      | "invalid_now"
      | "invalid_offset",
    message: string,
  ) {
    super(message);
    this.name = "TodayBriefValidationError";
  }
}

interface ValidatedCandidate {
  readonly source: TodayBriefCandidate;
  readonly canonicalId: CanonicalId;
  readonly triggerAt: string;
  readonly triggerAtMs: number;
  readonly severity: TodaySeverity | null;
  readonly timeCritical: boolean;
}

const utcTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CANDIDATES = 10_000;
const DAY_MS = 86_400_000;
const severityRank: Record<TodaySeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

export function generateTodayBrief(
  input: TodayBriefInput,
  options: TodayBriefGenerationOptions = {},
): TodayBriefResult {
  const validated = validateInput(input);
  const excludedCardIds = validateExcludedCardIds(options.excludedCardIds);
  const now = new Date(input.now);
  const generatedAt = now.toISOString();
  const windowStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const windowEndMs = windowStartMs + 7 * DAY_MS;
  const windowStart = new Date(windowStartMs).toISOString();
  const windowEnd = new Date(windowEndMs).toISOString();
  const objects = new Map(validated.registry.objects.map((object) => [object.canonicalId, object]));
  const eligible = validated.candidates.filter((candidate) => {
    if (excludedCardIds.has(createCardId(candidate))) return false;
    const object = objects.get(candidate.canonicalId);
    if (
      !validated.authorizedIds.has(candidate.canonicalId) ||
      object?.lifecycle !== "active" ||
      object.currentPath !== candidate.source.path ||
      candidate.source.sensitivity === "restricted" ||
      (candidate.source.sensitivity === "sensitive" && input.sensitiveSourcesEnabled !== true)
    ) {
      return false;
    }
    if (candidate.source.category === "forgotten") {
      return candidate.triggerAtMs >= windowStartMs && candidate.triggerAtMs <= windowEndMs;
    }
    if (candidate.source.category === "contradiction") {
      return candidate.source.verified && candidate.triggerAtMs <= now.getTime();
    }
    return (
      candidate.source.actionable &&
      candidate.triggerAtMs <= now.getTime() &&
      (!candidate.source.timeCritical ||
        (candidate.source.dueAt !== null && Date.parse(candidate.source.dueAt) <= windowEndMs))
    );
  });

  const representatives = TODAY_CATEGORIES.flatMap((category) => {
    const ranked = eligible
      .filter((item) => item.source.category === category)
      .sort(rankWithinCategory);
    return ranked[0] ? [ranked[0]] : [];
  }).sort(rankAcrossCategories);
  const selectedCandidates = representatives.slice(0, input.cardBudget);
  const cards = selectedCandidates.map((candidate) => toCard(candidate, windowStart, windowEnd));
  const omittedByCategoryLimit = countCategories(
    eligible.filter(
      (item) =>
        !representatives.some(
          (representative) =>
            representative.source.category === item.source.category &&
            representative.canonicalId === item.canonicalId,
        ),
    ),
  );
  const omittedByBudget = countCategories(representatives.slice(input.cardBudget));
  const forgottenOmitted = omittedByBudget.forgotten !== undefined;
  const displacements: TodayBriefResult["decision"]["displacements"][number][] = [];
  if (forgottenOmitted) {
    for (const card of cards) {
      if (card.category === "gap" && card.time_critical) {
        displacements.push({
          selected_card_id: card.card_id,
          displaced_category: "forgotten",
          reason_code: "time_critical_gap_before_forgotten",
        });
      } else if (
        card.category === "contradiction" &&
        (card.severity === "high" || card.severity === "critical")
      ) {
        displacements.push({
          selected_card_id: card.card_id,
          displaced_category: "forgotten",
          reason_code: "high_severity_contradiction_before_forgotten",
        });
      }
    }
  }
  const empty = cards.length === 0;
  return {
    schema_version: "osborn-today-brief-v1",
    state: empty ? "empty" : "brief",
    cards,
    source_event_offset: input.sourceEventOffset,
    generated_at: generatedAt,
    empty_message: empty ? "今天没有值得打扰你的内容" : null,
    decision: {
      budget: input.cardBudget,
      eligible: eligible.length,
      selected: cards.length,
      omitted_by_category_limit: omittedByCategoryLimit,
      omitted_by_budget: omittedByBudget,
      displacements,
    },
  };
}

function validateExcludedCardIds(value: ReadonlySet<string> | undefined): ReadonlySet<string> {
  if (value === undefined) return new Set();
  if (!(value instanceof Set) || value.size > MAX_CANDIDATES) {
    throw new TodayBriefValidationError(
      "invalid_candidate",
      "Excluded Today card IDs are invalid.",
    );
  }
  for (const cardId of value) {
    if (!/^card_[0-9a-f]{32}$/.test(cardId)) {
      throw new TodayBriefValidationError(
        "invalid_candidate",
        "Excluded Today card IDs are invalid.",
      );
    }
  }
  return value;
}

function validateInput(input: TodayBriefInput): {
  readonly registry: CanonicalRegistry;
  readonly authorizedIds: ReadonlySet<CanonicalId>;
  readonly candidates: readonly ValidatedCandidate[];
} {
  if (!input || !isUtcTimestamp(input.now)) {
    throw new TodayBriefValidationError("invalid_now", "Today brief generation time is invalid.");
  }
  if (!Number.isSafeInteger(input.sourceEventOffset) || input.sourceEventOffset < 0) {
    throw new TodayBriefValidationError("invalid_offset", "Today brief offset is invalid.");
  }
  if (![0, 1, 2, 3].includes(input.cardBudget)) {
    throw new TodayBriefValidationError(
      "invalid_budget",
      "Today brief budget must be 0 through 3.",
    );
  }
  const registry = validateCanonicalRegistry(input.registry);
  if (
    !Array.isArray(input.authorizedCanonicalIds) ||
    input.authorizedCanonicalIds.length > MAX_CANDIDATES
  ) {
    throw new TodayBriefValidationError("invalid_authorization", "Authorization set is invalid.");
  }
  let authorizedIds: Set<CanonicalId>;
  try {
    authorizedIds = new Set(input.authorizedCanonicalIds.map(parseCanonicalId));
  } catch {
    throw new TodayBriefValidationError(
      "invalid_authorization",
      "Authorization set contains an invalid canonical ID.",
    );
  }
  if (authorizedIds.size !== input.authorizedCanonicalIds.length) {
    throw new TodayBriefValidationError(
      "invalid_authorization",
      "Authorization set contains a duplicate canonical ID.",
    );
  }
  if (!Array.isArray(input.candidates) || input.candidates.length > MAX_CANDIDATES) {
    throw new TodayBriefValidationError("invalid_candidate", "Today candidates are invalid.");
  }
  const candidateKeys = new Set<string>();
  const candidates = input.candidates.map((source) => {
    try {
      const canonicalId = parseCanonicalId(source.canonicalId);
      const key = `${source.category}\u0000${canonicalId}`;
      if (candidateKeys.has(key)) throw new Error("duplicate category/canonical candidate");
      candidateKeys.add(key);
      validateTitle(source.title);
      validatePath(source.path);
      if (!SENSITIVITIES.includes(source.sensitivity)) throw new Error("invalid sensitivity");
      validateProvenance(source.provenance);
      if (source.category === "forgotten") {
        if (source.kind !== "explicit_reminder") throw new Error("invalid forgotten kind");
        const triggerAt = normalizeDateOrTimestamp(source.remindAt);
        return {
          source,
          canonicalId,
          triggerAt,
          triggerAtMs: Date.parse(triggerAt),
          severity: null,
          timeCritical: false,
        };
      }
      if (source.category === "contradiction") {
        if (
          source.kind !== "verified_contradiction" ||
          !(source.severity in severityRank) ||
          typeof source.verified !== "boolean"
        ) {
          throw new Error("invalid contradiction metadata");
        }
        const triggerAt = normalizeUtcTimestamp(source.detectedAt);
        return {
          source,
          canonicalId,
          triggerAt,
          triggerAtMs: Date.parse(triggerAt),
          severity: source.severity,
          timeCritical: false,
        };
      }
      if (
        source.category !== "gap" ||
        source.kind !== "evidence_gap" ||
        typeof source.actionable !== "boolean" ||
        typeof source.timeCritical !== "boolean"
      ) {
        throw new Error("invalid gap metadata");
      }
      const detectedAt = normalizeUtcTimestamp(source.detectedAt);
      const dueAt = source.dueAt === null ? null : normalizeUtcTimestamp(source.dueAt);
      if (source.timeCritical && source.dueAt === null) {
        throw new Error("time-critical gap requires due_at");
      }
      return {
        source,
        canonicalId,
        triggerAt: dueAt ?? detectedAt,
        triggerAtMs: Date.parse(detectedAt),
        severity: null,
        timeCritical: source.timeCritical,
      };
    } catch {
      throw new TodayBriefValidationError(
        "invalid_candidate",
        "Today candidate contains invalid metadata.",
      );
    }
  });
  return { registry, authorizedIds, candidates };
}

function rankWithinCategory(left: ValidatedCandidate, right: ValidatedCandidate): number {
  if (left.source.category === "contradiction" && right.source.category === "contradiction") {
    const severityDifference =
      severityRank[right.source.severity] - severityRank[left.source.severity];
    if (severityDifference !== 0) return severityDifference;
  }
  if (left.source.category === "gap" && right.source.category === "gap") {
    if (left.source.timeCritical !== right.source.timeCritical)
      return left.source.timeCritical ? -1 : 1;
    const leftDue =
      left.source.dueAt === null ? Number.POSITIVE_INFINITY : Date.parse(left.source.dueAt);
    const rightDue =
      right.source.dueAt === null ? Number.POSITIVE_INFINITY : Date.parse(right.source.dueAt);
    if (leftDue !== rightDue) return leftDue - rightDue;
  }
  if (left.triggerAtMs !== right.triggerAtMs) return left.triggerAtMs - right.triggerAtMs;
  return compareText(left.canonicalId, right.canonicalId);
}

function rankAcrossCategories(left: ValidatedCandidate, right: ValidatedCandidate): number {
  const tierDifference = priorityTier(left) - priorityTier(right);
  return tierDifference !== 0 ? tierDifference : rankWithinCategory(left, right);
}

function priorityTier(candidate: ValidatedCandidate): number {
  if (candidate.source.category === "gap" && candidate.source.timeCritical) return 1;
  if (
    candidate.source.category === "contradiction" &&
    (candidate.source.severity === "high" || candidate.source.severity === "critical")
  ) {
    return 2;
  }
  if (candidate.source.category === "forgotten") return 3;
  if (candidate.source.category === "contradiction") return 4;
  return 5;
}

function toCard(
  candidate: ValidatedCandidate,
  windowStart: string,
  windowEnd: string,
): TodayBriefCard {
  const reason = reasonFor(candidate);
  return {
    card_id: createCardId(candidate),
    canonical_id: candidate.canonicalId,
    category: candidate.source.category,
    kind: candidate.source.kind,
    title: candidate.source.title,
    path: candidate.source.path,
    trigger_at: candidate.triggerAt,
    severity: candidate.severity,
    time_critical: candidate.timeCritical,
    reason: {
      ...reason,
      priority_tier: priorityTier(candidate),
      window_start: windowStart,
      window_end: windowEnd,
    },
    provenance: [...candidate.source.provenance]
      .sort((left, right) =>
        compareText(
          `${left.capturedAt}\u0000${left.sourceEventId}`,
          `${right.capturedAt}\u0000${right.sourceEventId}`,
        ),
      )
      .map((source) => ({
        source_event_id: source.sourceEventId,
        source_url: source.sourceUrl,
        captured_at: normalizeUtcTimestamp(source.capturedAt),
      })),
    actions: TODAY_ACTIONS,
  };
}

function reasonFor(candidate: ValidatedCandidate): {
  readonly code: "actionable_evidence_gap" | "explicit_reminder_due" | "verified_contradiction";
  readonly detail: string;
} {
  if (candidate.source.category === "forgotten") {
    return {
      code: "explicit_reminder_due",
      detail: "Explicit remind_at is due within the UTC seven-day window.",
    };
  }
  if (candidate.source.category === "contradiction") {
    return {
      code: "verified_contradiction",
      detail: `Verified ${candidate.source.severity} contradiction selected within the declared card budget.`,
    };
  }
  return {
    code: "actionable_evidence_gap",
    detail: candidate.source.timeCritical
      ? "Actionable time-critical gap is due within the UTC seven-day window."
      : "Actionable evidence gap selected within the declared card budget.",
  };
}

function countCategories(candidates: readonly ValidatedCandidate[]): CategoryCounts {
  const counts: CategoryCounts = {};
  for (const candidate of candidates) {
    const category = candidate.source.category;
    counts[category] = (counts[category] ?? 0) + 1;
  }
  return counts;
}

function createCardId(candidate: ValidatedCandidate): string {
  const hash = new Bun.CryptoHasher("sha256")
    .update(
      `today-brief-v1\u0000${candidate.source.category}\u0000${candidate.canonicalId}\u0000${candidate.triggerAt}`,
    )
    .digest("hex");
  return `card_${hash.slice(0, 32)}`;
}

function validateTitle(value: string): void {
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    value.length < 1 ||
    value.length > 200 ||
    value.includes("\u0000") ||
    containsSecretLikeContent(value)
  ) {
    throw new Error("invalid title");
  }
}

function validatePath(value: string): void {
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    value.length < 4 ||
    value.length > 1_024 ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("\u0000") ||
    value.includes("\r") ||
    value.includes("\n") ||
    !value.endsWith(".md") ||
    value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error("invalid path");
  }
}

function validateProvenance(value: readonly TodayCandidateProvenanceInput[]): void {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    throw new Error("invalid provenance");
  }
  const eventIds = new Set<string>();
  for (const source of value) {
    parseEventId(source.sourceEventId);
    if (
      eventIds.has(source.sourceEventId) ||
      typeof source.sourceUrl !== "string" ||
      source.sourceUrl.trim() !== source.sourceUrl ||
      source.sourceUrl.length < 1 ||
      source.sourceUrl.length > 2_048 ||
      source.sourceUrl.includes("\u0000") ||
      containsSecretLikeContent(source.sourceUrl) ||
      !isUtcTimestamp(source.capturedAt)
    ) {
      throw new Error("invalid provenance");
    }
    eventIds.add(source.sourceEventId);
  }
}

function normalizeDateOrTimestamp(value: string): string {
  if (datePattern.test(value)) {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
      throw new Error("invalid date");
    }
    return parsed.toISOString();
  }
  return normalizeUtcTimestamp(value);
}

function normalizeUtcTimestamp(value: string): string {
  if (!isUtcTimestamp(value)) throw new Error("invalid timestamp");
  return new Date(value).toISOString();
}

function isUtcTimestamp(value: string): boolean {
  if (typeof value !== "string" || !utcTimestampPattern.test(value)) return false;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return false;
  const [datePart, timePart] = value.split("T");
  const [year, month, day] = (datePart ?? "").split("-").map(Number);
  const [hour, minute, secondPart] = (timePart ?? "").replace(/Z$/, "").split(":");
  const second = Number((secondPart ?? "").split(".")[0]);
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() + 1 === month &&
    parsed.getUTCDate() === day &&
    parsed.getUTCHours() === Number(hour) &&
    parsed.getUTCMinutes() === Number(minute) &&
    parsed.getUTCSeconds() === second
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
