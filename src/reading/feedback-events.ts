/** §5.8 feedback-event view: PA reader events (bridge `feedback_event` records) and local
 * reading labels projected onto one read-only shape. Pure; nothing is persisted. */

export type FeedbackEventType =
  | "read"
  | "unread"
  | "star"
  | "unstar"
  | "archive"
  | "unarchive"
  | "worth_reading"
  | "defer"
  | "irrelevant"
  | "owner_judgment";
export type FeedbackPhase = "pre_read" | "post_read" | null;

export interface FeedbackEventRow {
  readonly item_id: string;
  readonly event_type: FeedbackEventType;
  readonly phase: FeedbackPhase;
  readonly reason: string;
  readonly source_channel: "pa_reader" | "brain_local";
  readonly occurred_at: string;
}

const PA_EVENT_TYPES: Record<string, FeedbackEventType> = {
  "knowledge.read": "read",
  "knowledge.unread": "unread",
  "knowledge.starred": "star",
  "knowledge.unstarred": "unstar",
  "knowledge.archived": "archive",
  "knowledge.unarchived": "unarchive",
  "reading.value.worth_reading": "worth_reading",
  "reading.value.defer": "defer",
  "reading.value.not_relevant": "irrelevant",
  "reading.value.changed_view": "owner_judgment",
  "reading.value.action_taken": "owner_judgment",
};
const LOCAL_DECISIONS: Record<string, FeedbackEventType> = {
  worth_reading: "worth_reading",
  defer: "defer",
  not_relevant: "irrelevant",
};
const PHASES: Record<string, FeedbackPhase> = {
  before_reading: "pre_read",
  after_reading: "post_read",
  pre_read: "pre_read",
  post_read: "post_read",
};

export interface LocalFeedbackLike {
  readonly version_id: string;
  readonly decision: string;
  readonly stage: string;
  readonly reason: string;
  readonly created_at: number;
}
export interface CandidateIdentity {
  readonly version_id: string | null;
  readonly canonical_id: string | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
const instant = (v: unknown): string | null => {
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  if (typeof v === "number" && Number.isFinite(v)) return new Date(v).toISOString();
  return null;
};

/** PA canonical id when known, otherwise the transitional `sha256:<version_id>` key. */
export function itemIdFor(
  canonicalId: string | null | undefined,
  versionId: string | null | undefined,
): string | null {
  if (typeof canonicalId === "string" && canonicalId !== "") return canonicalId;
  if (typeof versionId === "string" && versionId !== "") return `sha256:${versionId}`;
  return null;
}

export function projectFeedbackEvents(input: {
  bridgeEvents: readonly unknown[];
  localFeedback: readonly LocalFeedbackLike[];
  candidates: readonly CandidateIdentity[];
}): FeedbackEventRow[] {
  const canonicalByVersion = new Map<string, string>();
  for (const c of input.candidates)
    if (c.version_id && c.canonical_id) canonicalByVersion.set(c.version_id, c.canonical_id);
  const rows: FeedbackEventRow[] = [];
  for (const raw of input.bridgeEvents) {
    // Bridge rows may wrap the envelope; malformed rows are skipped, never thrown.
    const event = isRecord(raw) && isRecord(raw.event) ? raw.event : raw;
    if (!isRecord(event)) continue;
    const eventType = PA_EVENT_TYPES[String(event.event_type)];
    const occurredAt = instant(event.occurred_at);
    const itemId = itemIdFor(
      typeof event.brain_canonical_id === "string" ? event.brain_canonical_id : null,
      typeof event.local_version_id === "string" ? event.local_version_id : null,
    );
    if (!eventType || !occurredAt || !itemId) continue;
    rows.push({
      item_id: itemId,
      event_type: eventType,
      phase: PHASES[String(event.phase)] ?? null,
      reason: text(event.reason, 1024),
      source_channel: "pa_reader",
      occurred_at: occurredAt,
    });
  }
  for (const fb of input.localFeedback) {
    const eventType = LOCAL_DECISIONS[fb.decision];
    const occurredAt = instant(fb.created_at);
    const itemId = itemIdFor(canonicalByVersion.get(fb.version_id) ?? null, fb.version_id);
    if (!eventType || !occurredAt || !itemId) continue;
    rows.push({
      item_id: itemId,
      event_type: eventType,
      phase: PHASES[fb.stage] ?? null,
      reason: text(fb.reason, 1024),
      source_channel: "brain_local",
      occurred_at: occurredAt,
    });
  }
  const seen = new Set<string>();
  return rows
    .filter((r) => {
      const key = `${r.item_id}|${r.event_type}|${r.phase}|${r.occurred_at}|${r.source_channel}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort(
      (a, b) =>
        a.occurred_at.localeCompare(b.occurred_at) ||
        a.item_id.localeCompare(b.item_id) ||
        a.event_type.localeCompare(b.event_type),
    );
}
