export type Level = "H" | "M" | "L" | "U";
export interface QualityDimension {
  id: string;
  value: number | null;
  scope: string;
  check_id: string | null;
}
export interface Quality {
  body_hash: string;
  context_hash: string;
  dimensions: QualityDimension[];
  checks: { id: string; body_hash: string; valid_at: string; expires_at: string }[];
}
export interface Question {
  id: string;
  keywords: string[];
  topic_ids: string[];
  created_at: string;
  expires_at: string;
  deadline: string | null;
  time_sensitive: boolean;
}
export interface Candidate {
  canonical_id: string;
  version_id: string;
  scope: string;
  source_id: string;
  body: string;
  body_hash: string;
  title: string;
  title_hash: string;
  available_at: string;
  event_at: string | null;
  published_at: string | null;
  completeness: "complete" | "partial" | "unknown";
  quality: Quality | null;
}
export interface RecommendationInput {
  schema_version: "brain-recommendation-input/1";
  scope: string;
  as_of: string;
  budget_minutes: 60 | 90 | 120;
  include_completed: boolean;
  profile: {
    epoch: number;
    revision: number;
    personalization_enabled: boolean;
    questions: Question[];
    topics: { topic_id: string; value: "more" | "less" | "neutral" }[];
    blocked_sources: string[];
  };
  presentation: {
    revision: number;
    last_exploration_topic: string | null;
    completed_hashes: string[];
    deferred: { body_hash: string; until: string }[];
    served: { body_hash: string; at: string }[];
  };
  candidates: Candidate[];
}
export interface RankedItem {
  canonical_id: string;
  version_id: string;
  body_hash: string;
  c: "H" | "L" | "U";
  p: Level;
  priority: number;
  minutes: number;
  estimate_is_lower_bound: boolean;
  reasons: string[];
  matches: {
    field: "title" | "body";
    hash: string;
    keyword: string;
    start: number;
    end: number;
    quote: string;
  }[];
  topics: string[];
  deadline: string | null;
  time: string | null;
  served: string | null;
  exploration: boolean;
}
