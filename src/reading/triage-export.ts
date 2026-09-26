/** Triage export (WP-B4): the reading-plan candidates that may leave the machine, for Alpha's
 * Jev shadow. Follows the store's cloud-processing rules: PA-sourced snapshots never leave,
 * access-denied sources never leave, rights `external_processing: deny` never leaves. Excluded
 * items carry an id and a reason only. Pure. Contract: config/reading-triage-items.schema.json. */
import type { ReadingCandidate, ReadingPlan } from "../local-console/reading-types.ts";
import type { ContentPolicy } from "../security/provider-policy.ts";
import { itemIdFor } from "./feedback-events.ts";

export const TRIAGE_ITEMS_SCHEMA = "brain-reading-triage-items" as const;
export const TRIAGE_ITEMS_VERSION = "1.0" as const;
const TEXT_CHARS = 24_000;
const URL_CHARS = 4_000;

export interface TriageSource {
  readonly text: string;
  readonly source_key: string;
  readonly access_allowed: boolean;
  readonly external_processing: "deny" | "allowlisted" | null;
  /** Explicit content policy for the source; null means unknown, which never leaves the machine. */
  readonly policy: ContentPolicy | null;
}
export type ExcludeReason =
  | "policy_unknown"
  | "policy_not_cloud_allowed"
  | "policy_restricted"
  | "rights_external_processing_denied"
  | "no_version"
  | "no_body_hash"
  | "no_text";

export interface TriageItem {
  readonly item_id: string;
  readonly version_id: string;
  readonly title: string;
  readonly source_url: string | null;
  readonly text: string;
  readonly body_sha256: string;
  readonly local: {
    readonly selected: boolean;
    readonly disposition: ReadingCandidate["disposition"];
    readonly semantic_conclusion: ReadingCandidate["semantic"]["conclusion"];
  };
}
export interface TriageItemsDocument {
  readonly schema_name: typeof TRIAGE_ITEMS_SCHEMA;
  readonly schema_version: typeof TRIAGE_ITEMS_VERSION;
  readonly generated_at: string;
  readonly plan_id: string;
  readonly policy_version: string;
  readonly question: string;
  readonly items: TriageItem[];
  readonly excluded: { item_id: string; reason: ExcludeReason }[];
}

/** True when the source may be sent to an external model, else the reason it may not. */
export function exportAllowed(source: TriageSource): true | ExcludeReason {
  if (source.source_key.startsWith("pa:") || source.source_key.startsWith("pa-machine:"))
    return "policy_not_cloud_allowed";
  if (!source.access_allowed) return "policy_restricted";
  if (source.external_processing === "deny") return "rights_external_processing_denied";
  if (source.policy === null) return "policy_unknown";
  if (source.policy.sensitivity !== "public" || source.policy.provider_policy !== "cloud_allowed")
    return "policy_not_cloud_allowed";
  return true;
}

function truncateChars(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

export function buildTriageItems(input: {
  plan: ReadingPlan;
  sources: ReadonlyMap<string, TriageSource>;
  generatedAt: string;
}): TriageItemsDocument {
  const items: TriageItem[] = [];
  const excluded: { item_id: string; reason: ExcludeReason }[] = [];
  for (const c of input.plan.items) {
    if (!c.version_id) {
      excluded.push({ item_id: c.canonical_id ?? c.entry_id, reason: "no_version" });
      continue;
    }
    const itemId = itemIdFor(c.canonical_id, c.version_id) ?? c.entry_id;
    // The plan never verified this body (e.g. source budget exhausted): nothing binds the text.
    if (!c.body_sha256) {
      excluded.push({ item_id: itemId, reason: "no_body_hash" });
      continue;
    }
    const source = input.sources.get(c.version_id);
    if (!source || source.text.trim() === "") {
      excluded.push({ item_id: itemId, reason: "no_text" });
      continue;
    }
    const allowed = exportAllowed(source);
    if (allowed !== true) {
      excluded.push({ item_id: itemId, reason: allowed });
      continue;
    }
    items.push({
      item_id: itemId,
      version_id: c.version_id,
      title: c.title.slice(0, 2000),
      // The inbox accepts URLs up to 8 192 chars; the contract carries 4 000. Display metadata only, never truncated into a wrong URL.
      source_url: c.source_url !== null && c.source_url.length > URL_CHARS ? null : c.source_url,
      text: truncateChars(source.text, TEXT_CHARS),
      body_sha256: c.body_sha256,
      local: {
        selected: c.selected,
        disposition: c.disposition,
        semantic_conclusion: c.semantic.conclusion,
      },
    });
  }
  return {
    schema_name: TRIAGE_ITEMS_SCHEMA,
    schema_version: TRIAGE_ITEMS_VERSION,
    generated_at: input.generatedAt,
    plan_id: input.plan.plan_id,
    policy_version: input.plan.policy_version,
    question: input.plan.input.question,
    items,
    excluded,
  };
}
