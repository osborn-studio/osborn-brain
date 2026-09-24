import { createHash } from "node:crypto";
import validate from "./input-validator.cjs";
import { CONTENT_CONTEXT, deriveCStar } from "./quality.ts";
import taxonomy from "./taxonomy-v1.json";
import { compareIds, createMatcher, readingEstimate } from "./text.ts";
import type { Level, RankedItem, RecommendationInput } from "./types.ts";

export const POLICY_VERSION = "brain-recommendation/1.0.0";
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
    .join(",")}}`;
}
const priorities = {
  H: { H: 1, M: 2, L: 6, U: 4 },
  L: { H: 3, M: 5, L: 9, U: 8 },
  U: { H: 3, M: 5, L: 9, U: 7 },
};
export function priority(c: "H" | "L" | "U", p: Level): number {
  return priorities[c][p];
}
const validDate = (s: string) => Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
function ensureInput(value: unknown): asserts value is RecommendationInput {
  // Reject malformed or over-budget snapshots before validation, hashing or normalization.
  if (!value || typeof value !== "object") throw new Error("invalid_recommendation_input");
  const raw = value as Partial<RecommendationInput>;
  if (!Array.isArray(raw.candidates) || raw.candidates.length > 100)
    throw new Error("invalid_recommendation_input");
  let sourceBytes = 0;
  for (const c of raw.candidates) {
    if (!c || c.scope !== raw.scope) throw new Error("scope_mismatch");
    if (typeof c.body !== "string" || typeof c.title !== "string")
      throw new Error("invalid_recommendation_input");
    const size = Buffer.byteLength(c.body, "utf8"),
      titleSize = Buffer.byteLength(c.title, "utf8");
    sourceBytes += size + titleSize;
    if (size > 2 * 1024 * 1024 || titleSize > 16384 || sourceBytes > 64 * 1024 * 1024)
      throw new Error("snapshot_byte_limit");
  }
  if (!validate(value)) throw new Error("invalid_recommendation_input");
  const i = value;
  const check = (date: string | null) => {
    if (date !== null && !validDate(date)) throw new Error("invalid_date");
  };
  check(i.as_of);
  const unique = (xs: string[]) => {
    if (new Set(xs).size !== xs.length) throw new Error("duplicate_identity");
  };
  unique(i.candidates.map((c) => JSON.stringify([c.scope, c.canonical_id, c.version_id])));
  unique(i.profile.questions.map((q) => q.id));
  unique(i.profile.topics.map((t) => t.topic_id));
  for (const q of i.profile.questions) {
    [q.created_at, q.expires_at, q.deadline].forEach(check);
    if (q.expires_at <= q.created_at) throw new Error("invalid_question_window");
  }
  for (const c of i.candidates) {
    [c.available_at, c.event_at, c.published_at].forEach(check);
    if (!c.body.isWellFormed() || !c.title.isWellFormed()) throw new Error("invalid_unicode");
    if (c.quality) {
      unique(c.quality.dimensions.map((d) => d.id));
      unique(c.quality.checks.map((k) => k.id));
      for (const k of c.quality.checks) {
        check(k.valid_at);
        check(k.expires_at);
        if (k.valid_at >= k.expires_at) throw new Error("invalid_check_window");
      }
    }
  }
  for (const x of i.presentation.deferred) check(x.until);
  for (const x of i.presentation.served) {
    check(x.at);
    if (x.at > i.as_of) throw new Error("future_presentation");
  }
  unique(i.presentation.served.map((s) => s.body_hash));
  unique(i.presentation.deferred.map((s) => s.body_hash));
  const ids = new Set(taxonomy.topics.map((t) => t.id));
  for (const id of [
    ...i.profile.topics.map((t) => t.topic_id),
    ...i.profile.questions.flatMap((q) => q.topic_ids),
  ])
    if (!ids.has(id)) throw new Error("unknown_topic");
}
function order(a: RankedItem, b: RankedItem) {
  if (a.priority !== b.priority) return a.priority - b.priority;
  const deadline = compareIds(a.deadline ?? "~", b.deadline ?? "~");
  if (deadline) return deadline;
  if (a.time !== b.time) {
    if (a.time === null) return 1;
    if (b.time === null) return -1;
    return compareIds(b.time, a.time);
  }
  if (a.deadline === null && b.deadline === null && a.time === null && b.time === null) {
    const rotation = compareIds(a.served ?? "", b.served ?? "");
    if (rotation) return rotation;
  }
  return compareIds(a.canonical_id, b.canonical_id) || compareIds(a.version_id, b.version_id);
}
/** Trusted server snapshot in; immutable derived plan out. No authentication or persistence is implied. */
export function recommend(value: RecommendationInput) {
  ensureInput(value);
  const i = value;
  const candidates: RankedItem[] = [];
  const remainder: { canonical_id: string; version_id: string; reason: string }[] = [];
  const skip = (c: { canonical_id: string; version_id: string }, reason: string) =>
    remainder.push({ canonical_id: c.canonical_id, version_id: c.version_id, reason });
  let bytes = 0;
  const encoder = new TextEncoder();
  const sorted = [...i.candidates].sort(
    (a, b) =>
      compareIds(b.available_at, a.available_at) ||
      compareIds(a.canonical_id, b.canonical_id) ||
      compareIds(a.version_id, b.version_id),
  );
  const latest = new Map<string, string>();
  for (const c of sorted) {
    // Wrong-scope rows must not leak even their IDs through diagnostics.
    if (c.scope !== i.scope) continue;
    if (i.profile.blocked_sources.includes(c.source_id)) {
      skip(c, "SOURCE_BLOCKED");
      continue;
    }
    if (c.available_at > i.as_of) {
      skip(c, "NOT_YET_AVAILABLE");
      continue;
    }
    if (latest.has(c.canonical_id)) {
      skip(c, "SUPERSEDED_IN_SNAPSHOT");
      continue;
    }
    const peers = sorted.filter(
      (x) => x.canonical_id === c.canonical_id && x.available_at === c.available_at,
    );
    latest.set(c.canonical_id, c.version_id);
    if (peers.length > 1) {
      skip(c, "AMBIGUOUS_SOURCE_VERSION");
      continue;
    }
    const size = encoder.encode(c.body).length;
    if (!c.body.trim() || sha256(c.body) !== c.body_hash || sha256(c.title) !== c.title_hash) {
      skip(c, "SOURCE_UNAVAILABLE_OR_HASH_MISMATCH");
      continue;
    }
    if (size > 2 * 1024 * 1024 || bytes + size > 64 * 1024 * 1024) {
      skip(c, "COVERAGE_LIMIT");
      continue;
    }
    bytes += size;
    if (!i.include_completed && i.presentation.completed_hashes.includes(c.body_hash)) {
      skip(c, "COMPLETED");
      continue;
    }
    if (i.presentation.deferred.some((d) => d.body_hash === c.body_hash && d.until > i.as_of)) {
      skip(c, "DEFERRED");
      continue;
    }
    const estimate = readingEstimate(c.body);
    if (estimate.minutes > i.budget_minutes) {
      skip(c, "LONG_READ");
      continue;
    }
    const bm = createMatcher(c.body),
      tm = createMatcher(c.title);
    const matches: RankedItem["matches"] = [];
    const cache = new Map<string, boolean>();
    const hit = (keyword: string) => {
      if (cache.has(keyword)) return cache.get(keyword)!;
      const body = bm(keyword),
        title = tm(keyword);
      for (const [field, list, hash] of [
        ["body", body, c.body_hash],
        ["title", title, c.title_hash],
      ] as const)
        for (const span of list.slice(0, 1))
          if (matches.length < 64) matches.push({ field, hash, keyword, ...span });
      const result = body.length + title.length > 0;
      cache.set(keyword, result);
      return result;
    };
    const topics = taxonomy.topics
      .filter((t) => t.aliases.some(hit))
      .map((t) => t.id)
      .sort(compareIds);
    const enabled = i.profile.personalization_enabled;
    const qs = enabled
      ? i.profile.questions.filter(
          (q) =>
            q.created_at <= i.as_of &&
            i.as_of < q.expires_at &&
            (q.keywords.some(hit) || q.topic_ids.some((t) => topics.includes(t))),
        )
      : [];
    const prefs = enabled ? i.profile.topics.filter((t) => topics.includes(t.topic_id)) : [];
    const less = prefs.some((p) => p.value === "less"),
      more = prefs.some((p) => p.value === "more");
    const scanLimited = bm.scan_limited || tm.scan_limited;
    const p: Level = qs.length ? "H" : scanLimited ? "U" : less ? "L" : more ? "M" : "U";
    const quality = deriveCStar(c.quality, c.body_hash, CONTENT_CONTEXT, i.as_of);
    const deadlines = qs
      .map((q) => q.deadline)
      .filter((d): d is string => d !== null && d > i.as_of)
      .sort(compareIds);
    const reliable = [c.event_at, c.published_at].filter(
      (t): t is string => t !== null && t <= i.as_of,
    );
    const reasons = [
      quality.reason,
      p === "H"
        ? "EXPLICIT_QUESTION"
        : p === "M"
          ? "EXPLICIT_MORE"
          : p === "L"
            ? "EXPLICIT_LESS"
            : "NO_PREFERENCE_EVIDENCE",
    ];
    if (scanLimited) reasons.push("MATCH_SCAN_LIMIT");
    if (qs.length && less) reasons.push("GOAL_OVERRIDES_SOFT_LESS");
    if ([c.event_at, c.published_at].some((d) => d !== null && d > i.as_of))
      reasons.push("FUTURE_DATE_IGNORED");
    candidates.push({
      canonical_id: c.canonical_id,
      version_id: c.version_id,
      body_hash: c.body_hash,
      c: quality.level,
      p,
      priority: priority(quality.level, p),
      minutes: estimate.minutes,
      estimate_is_lower_bound: c.completeness !== "complete" || estimate.unsupported_script,
      reasons,
      matches,
      topics,
      deadline: deadlines[0] ?? null,
      time: qs.some((q) => q.time_sensitive) ? (reliable[0] ?? null) : null,
      served: i.presentation.served.find((x) => x.body_hash === c.body_hash)?.at ?? null,
      exploration: false,
    });
  }
  candidates.sort(order);
  const hashes = new Set<string>();
  const folded: RankedItem[] = [];
  for (const c of candidates) {
    if (hashes.has(c.body_hash)) {
      skip(c, "EXACT_DUPLICATE");
      continue;
    }
    hashes.add(c.body_hash);
    folded.push(c);
  }
  const selected: RankedItem[] = [];
  let total = 0;
  for (const c of folded) {
    if (selected.length < 12 && total + c.minutes <= i.budget_minutes) {
      selected.push(c);
      total += c.minutes;
    }
  }
  let nextTopic = i.presentation.last_exploration_topic;
  if (selected.length >= 10) {
    const existing = selected[9]!;
    const remainingBudget = i.budget_minutes - total + existing.minutes;
    const eligible = folded.filter(
      (c) =>
        c.c === "H" &&
        c.p === "U" &&
        c.minutes <= remainingBudget &&
        !selected.some((s) => s.body_hash === c.body_hash),
    );
    const topic = (c: RankedItem) => c.topics[0] ?? "__unclassified__";
    const available = [...new Set(eligible.map(topic))].sort(compareIds);
    const next =
      available.find((t) => nextTopic === null || compareIds(t, nextTopic) > 0) ?? available[0];
    const item = eligible
      .filter((c) => topic(c) === next)
      .sort(
        (a, b) =>
          compareIds(a.canonical_id, b.canonical_id) || compareIds(a.version_id, b.version_id),
      )[0];
    if (item) {
      selected[9] = { ...item, exploration: true };
      total = total - existing.minutes + item.minutes;
      nextTopic = next!;
    }
  }
  for (const c of folded)
    if (!selected.some((s) => s.body_hash === c.body_hash))
      skip(c, c.minutes > i.budget_minutes ? "LONG_READ" : "OUTSIDE_BUDGET");
  const snapshot = {
    schema_version: "brain-recommendation-plan/1",
    policy_version: POLICY_VERSION,
    taxonomy_version: taxonomy.version,
    scope: i.scope,
    as_of: i.as_of,
    profile_epoch: i.profile.epoch,
    profile_revision: i.profile.revision,
    presentation_revision: i.presentation.revision,
    retrieval_version: "pa-recent-available-100/1",
    input_hash: sha256(
      canonicalJson({
        ...i,
        candidates: i.candidates.map(({ body: _body, title: _title, ...metadata }) => metadata),
      }),
    ),
    selected,
    remainder: remainder.sort(
      (a, b) =>
        compareIds(a.canonical_id, b.canonical_id) || compareIds(a.version_id, b.version_id),
    ),
    estimated_minutes: total,
    next_exploration_topic: nextTopic,
  };
  return { ...snapshot, plan_hash: sha256(canonicalJson(snapshot)) };
}
