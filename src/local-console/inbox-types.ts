/** Inbox observations are system records, not owner reading judgments. */
export interface InboxRecord {
  entry_id: string;
  source_key: string;
  locator: string;
  title: string;
  source_url: string | null;
  media_type: string;
  synced_at: string;
  raw_sha256: string;
  body_sha256: string;
  observed_source_completeness: "partial" | "unknown";
  canonical_id: string | null;
  version_id: string | null;
  state: "captured" | "missing_body" | "unsupported" | "failed";
  error_class: string | null;
}

export interface InboxItem extends Omit<InboxRecord, "locator" | "source_key"> {
  updated_at: number;
  artifact_id: string | null;
  processing_state: "unprocessed" | "queued" | "running" | "ready" | "needs_attention";
  processing_error: string | null;
}

export interface InboxScanStatus {
  configured: boolean;
  state: "idle" | "running" | "succeeded" | "failed";
  last_scan_at: number | null;
  error_class: string | null;
  discovered: number;
  imported: number;
  unchanged: number;
  waiting_stable: number;
  excluded: number;
  failed: number;
  issues: { filename: string; error_class: string }[];
}

export interface InboxView {
  items: InboxItem[];
  scan: InboxScanStatus;
}

/** Operator configuration only: browser requests never accept filesystem roots. */
export interface ImaInboxConfig {
  root: string;
  captured_after: string;
  interval_seconds: number;
}
