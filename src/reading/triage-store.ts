/** Store adapters for WP-B4: read-only views over the local console store (reading plans,
 * snapshots, access policy, bridge feedback records, local labels). Nothing here writes. */
import { hashBytes } from "../capture/local-source.ts";
import { sourceEvidence } from "../local-console/curation.ts";
import { ReadingPlanner } from "../local-console/reading-plan.ts";
import type { ReadingFeedback, ReadingPlanView } from "../local-console/reading-types.ts";
import type { LocalConsoleStore } from "../local-console/store.ts";
import { type ContentPolicy, validateContentPolicy } from "../security/provider-policy.ts";
import { type FeedbackEventRow, itemIdFor, projectFeedbackEvents } from "./feedback-events.ts";
import type { CompareItem, CompareLabel } from "./triage-compare.ts";
import { buildTriageItems, type TriageItemsDocument, type TriageSource } from "./triage-export.ts";

export function readPlanView(store: LocalConsoleStore, plan: string): ReadingPlanView | null {
  const planner = new ReadingPlanner(store);
  if (plan === "latest") return planner.latest();
  try {
    return planner.view(plan);
  } catch {
    return null;
  }
}

export type PolicyLookup = (sourceKey: string) => ContentPolicy | null;
/** No policy file: nothing is authorized. */
export const noPolicy: PolicyLookup = () => null;

/** Operator policy rules: longest matching `source_key_prefix` wins; every rule must be a valid content policy. */
export function loadPolicyRules(value: unknown): PolicyLookup {
  if (!value || typeof value !== "object" || !Array.isArray((value as { rules?: unknown }).rules))
    throw new Error("policy_invalid");
  const rules = (value as { rules: unknown[] }).rules.map((rule) => {
    if (!rule || typeof rule !== "object") throw new Error("policy_invalid");
    const { source_key_prefix, ...policy } = rule as Record<string, unknown>;
    if (typeof source_key_prefix !== "string" || source_key_prefix === "")
      throw new Error("policy_invalid");
    let checked: ContentPolicy;
    try {
      checked = validateContentPolicy(policy);
    } catch {
      throw new Error("policy_invalid");
    }
    return { prefix: source_key_prefix, policy: checked };
  });
  return (sourceKey) => {
    const match = rules
      .filter((r) => sourceKey.startsWith(r.prefix))
      .sort((a, b) => b.prefix.length - a.prefix.length)[0];
    return match ? match.policy : null;
  };
}

/** Source text and policy inputs for every candidate with a version; unreadable snapshots are skipped. */
export function triageSourcesFor(
  store: LocalConsoleStore,
  view: ReadingPlanView,
  policyFor: PolicyLookup = noPolicy,
): Map<string, TriageSource> {
  const out = new Map<string, TriageSource>();
  for (const item of view.plan.items) {
    if (!item.version_id) continue;
    try {
      const source = store.readingSnapshot(item.version_id);
      const evidence = sourceEvidence(source.bytes, source.snapshot.source_key);
      // The text must be the very bytes the plan ranked: a changed snapshot is not exported.
      if (item.body_sha256 && hashBytes(evidence.text) !== item.body_sha256) continue;
      out.set(item.version_id, {
        text: evidence.text,
        source_key: source.snapshot.source_key,
        access_allowed: store.sourceAccessAllowed(item.version_id),
        external_processing: null,
        policy: policyFor(source.snapshot.source_key),
      });
    } catch {
      // Missing or unreadable snapshot: the item is reported as no_text by the export.
    }
  }
  return out;
}

export function exportTriage(
  store: LocalConsoleStore,
  plan: string,
  generatedAt: string,
  policyFor: PolicyLookup = noPolicy,
): TriageItemsDocument | null {
  const view = readPlanView(store, plan);
  if (!view) return null;
  return buildTriageItems({
    plan: view.plan,
    sources: triageSourcesFor(store, view, policyFor),
    generatedAt,
  });
}

export function feedbackEventsFor(
  store: LocalConsoleStore,
  plan: string,
): FeedbackEventRow[] | null {
  const view = readPlanView(store, plan);
  if (!view) return null;
  return projectFeedbackEvents({
    bridgeEvents: store.bridgeRecords("feedback_event"),
    mappings: store.bridgeRecords("mapping"),
    // Full label history, not only the latest label per version and stage.
    localFeedback: store.readingFeedbackHistory(view.plan.plan_id),
    candidates: view.plan.items.map((i) => ({
      version_id: i.version_id,
      canonical_id: i.canonical_id,
    })),
  });
}

/** Items and owner labels of a plan in the comparison shape (item ids as the export minted them). */
export function compareInputsFor(view: ReadingPlanView): {
  items: CompareItem[];
  labels: CompareLabel[];
} {
  const idOf = new Map<string, string>();
  const items: CompareItem[] = [];
  for (const c of view.plan.items) {
    // Same identity as the export (including its `excluded` entries), so every candidate is counted.
    const id = itemIdFor(c.canonical_id, c.version_id) ?? c.entry_id;
    if (c.version_id) idOf.set(c.version_id, id);
    items.push({ item_id: id, selected: c.selected });
  }
  const labels: CompareLabel[] = [];
  for (const f of view.feedback as ReadingFeedback[]) {
    const id = idOf.get(f.version_id);
    if (id) labels.push({ item_id: id, decision: f.decision, stage: f.stage });
  }
  return { items, labels };
}
