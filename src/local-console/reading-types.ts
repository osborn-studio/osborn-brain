import type { RuleDiagnostic } from "./scoring.ts";

export const READING_DOMAINS = [
  "finance",
  "biopharma",
  "technology",
  "socio-political",
  "linguistics",
  "mindset",
] as const;
export type ReadingDomain = (typeof READING_DOMAINS)[number];
export interface ReadingPlanInput {
  idempotency_key: string;
  question: string;
  domain: ReadingDomain;
  minutes: 60 | 90 | 120;
  keywords: string[];
}
export interface ReadingCandidate {
  entry_id: string;
  canonical_id: string | null;
  version_id: string | null;
  title: string;
  source_url: string | null;
  artifact_id: string | null;
  raw_sha256: string | null;
  body_sha256: string | null;
  source_completeness: "complete" | "partial" | "unknown";
  estimated_minutes: number | null;
  estimate_is_lower_bound: boolean;
  matched_keywords: string[];
  relevance_score: number;
  semantic: {
    state: "applicable" | "unavailable" | "question_mismatch" | "invalid";
    conclusion: "read" | "defer" | "investigate" | "unknown" | null;
    question: string | null;
    processing_revision: string | null;
    reasons: string[];
    reasons_truncated: boolean;
    verifiability: number | null;
    novelty: number | null;
    corroboration: number | null;
  };
  rule_diagnostic: RuleDiagnostic | null;
  rank: number | null;
  selected: boolean;
  exploration: boolean;
  disposition:
    | "selected"
    | "outside_budget"
    | "too_long"
    | "unrelated"
    | "deferred"
    | "unavailable";
  reason: string;
  error_class: string | null;
}
export interface ReadingPlan {
  plan_id: string;
  author: "system";
  input: ReadingPlanInput;
  created_at: number;
  generated_at: string;
  timezone: "UTC";
  policy_version: string;
  time_formula: string;
  scope: {
    inbox_limit: 100;
    unique_versions: number;
    max_source_bytes: number;
    source_bytes_read: number;
    max_selected: 12;
  };
  items: ReadingCandidate[];
  selected_minutes: number;
  selected_count: number;
  limitations: string[];
}
export interface ReadingFeedbackInput {
  idempotency_key: string;
  plan_id: string;
  version_id: string;
  decision: "worth_reading" | "defer" | "not_relevant";
  stage: "before_reading" | "after_reading";
  reason: string;
}
export interface ReadingFeedback extends ReadingFeedbackInput {
  feedback_id: string;
  author: "owner";
  created_at: number;
}
export interface ReadingFeedbackSummary {
  stage: ReadingFeedbackInput["stage"];
  candidate_count: number;
  labelled_count: number;
  selected_count: number;
  selected_labelled_count: number;
  worth_reading_count: number;
  overlap_count: number;
  missed_selection_count: number;
  missed_selection_denominator: number;
  selected_worth_reading_denominator: number;
  deferred_count: number;
  accuracy: null;
  calibrated: false;
}
export interface ReadingPlanView {
  plan: ReadingPlan;
  feedback: ReadingFeedback[];
  evaluation: { before_reading: ReadingFeedbackSummary; after_reading: ReadingFeedbackSummary };
}
