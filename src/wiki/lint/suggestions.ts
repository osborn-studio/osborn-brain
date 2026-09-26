/** Turn WL answers (from Alpha's judge-wl) into revision suggestions. Pure. A suggestion never
 * edits a page: it is queued for the owner (config/wiki-revision-queue.schema.json). */
import Ajv from "ajv";
import answersSchema from "../../../config/wiki-wl-answers.schema.json" with { type: "json" };
import { WikiGeneratorError } from "../source-pack.ts";
import type { WlPair } from "./pairs.ts";

export type WlVerdict = "contradicts" | "superseded" | "consistent" | "unrelated";
export interface WlAnswer {
  readonly pair_id: string;
  readonly selected: WlVerdict | null;
  readonly confidence: number | null;
  readonly distribution: Partial<Record<WlVerdict, number>>;
  readonly abstained: boolean;
  readonly backend_model: string;
  readonly cost_micros: number;
}
export interface WlAnswersDocument {
  readonly schema_name: "alpha-wiki-wl-answers";
  readonly schema_version: "1.0";
  readonly generated_at: string;
  readonly pairs_hash: string;
  readonly question_version: string;
  readonly answers: readonly WlAnswer[];
}

export interface SourceSpanReference {
  readonly kind: "source_span";
  readonly source_id: string;
  readonly source_version: string;
  readonly start: number;
  readonly end: number;
  readonly quote: string;
}
export interface RevisionSuggestion {
  readonly idempotency_key: string;
  readonly question: "WL";
  readonly text: string;
  readonly source_version_ids: readonly string[];
  readonly claim_references: readonly SourceSpanReference[];
  readonly change_reason: string;
  readonly dispute_scope: string;
  readonly status: "proposed";
  readonly confidence: number;
  readonly verdict: "contradicts" | "superseded";
}
export interface SuggestionStats {
  pairs: number;
  answered: number;
  unanswered: number;
  abstained: number;
  below_threshold: number;
  contradicts: number;
  superseded: number;
  consistent: number;
  unrelated: number;
  unknown_pair: number;
  suggestions: number;
  /** Cost of every answer in the file (matched or not): what was actually paid. */
  cost_micros: number;
  /** Cost of the answers that matched a current pair. */
  matched_cost_micros: number;
}

const ajv = new Ajv({ strict: true, allErrors: false });
const validateAnswers = ajv.compile<WlAnswersDocument>(answersSchema);

export function loadWlAnswers(value: unknown): WlAnswersDocument {
  if (!validateAnswers(value)) {
    const first = validateAnswers.errors?.[0];
    throw new WikiGeneratorError(
      "answers_schema",
      first ? `${first.instancePath} ${first.message}` : undefined,
    );
  }
  return value;
}

const VERDICT_TEXT = { contradicts: "相矛盾", superseded: "已被取代" } as const;
const NO_CITATION = /\^\[source:[^\]]*\]/g;
const clean = (text: string) => text.replace(NO_CITATION, "").replace(/\s+/g, " ").trim();
/** Keep suggestion text well under the queue schema's 4000-character limit. */
const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

export function buildSuggestions(
  pairs: readonly WlPair[],
  answers: WlAnswersDocument,
  options: { minConfidence: number },
): { suggestions: RevisionSuggestion[]; stats: SuggestionStats } {
  const byId = new Map(pairs.map((p) => [p.pair_id, p]));
  const stats: SuggestionStats = {
    pairs: pairs.length,
    answered: 0,
    unanswered: 0,
    abstained: 0,
    below_threshold: 0,
    contradicts: 0,
    superseded: 0,
    consistent: 0,
    unrelated: 0,
    unknown_pair: 0,
    suggestions: 0,
    cost_micros: 0,
    matched_cost_micros: 0,
  };
  const suggestions: RevisionSuggestion[] = [];
  const answeredIds = new Set<string>();
  for (const answer of answers.answers) {
    stats.cost_micros += answer.cost_micros;
    const pair = byId.get(answer.pair_id);
    if (!pair) {
      stats.unknown_pair += 1;
      continue;
    }
    if (answeredIds.has(answer.pair_id)) continue;
    answeredIds.add(answer.pair_id);
    stats.answered += 1;
    stats.matched_cost_micros += answer.cost_micros;
    if (answer.abstained || answer.selected === null || answer.confidence === null) {
      stats.abstained += 1;
      continue;
    }
    if (answer.confidence < options.minConfidence) {
      stats.below_threshold += 1;
      continue;
    }
    stats[answer.selected] += 1;
    if (answer.selected !== "contradicts" && answer.selected !== "superseded") continue;
    const candidateRef = `${pair.candidate.source_id}@${pair.candidate.source_version}`;
    const citedRefs = pair.cited_snippets.map((s) => `${s.source_id}@${s.source_version}`);
    const confidence = Math.round(answer.confidence * 1000) / 1000;
    suggestions.push({
      idempotency_key: pair.pair_id,
      question: "WL",
      text: `「${clip(clean(pair.assertion_text), 600)}」与新材料《${clip(clean(pair.candidate.title), 200)}》（${candidateRef}，${pair.candidate.available_at}）${VERDICT_TEXT[answer.selected]}（置信度 ${confidence.toFixed(2)}）。请核对后决定是否修订；lint 不改正文。`,
      source_version_ids: [...new Set([candidateRef, ...citedRefs])],
      claim_references: pair.cited_snippets.map((s) => ({
        kind: "source_span" as const,
        source_id: s.source_id,
        source_version: s.source_version,
        start: s.start,
        end: s.end,
        quote: s.text,
      })),
      change_reason: `WL:${answer.selected}@${confidence.toFixed(2)}`,
      dispute_scope: pair.page,
      status: "proposed",
      confidence,
      verdict: answer.selected,
    });
  }
  stats.unanswered = pairs.length - stats.answered;
  stats.suggestions = suggestions.length;
  return { suggestions, stats };
}

export function queueDocument(suggestions: readonly RevisionSuggestion[], generatedAt: string) {
  return {
    schema_name: "brain-wiki-revision-queue" as const,
    schema_version: "1.0" as const,
    generated_at: generatedAt,
    suggestions,
  };
}
