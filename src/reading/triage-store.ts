/** Store adapters for WP-B4: read-only views over the local console store (reading plans,
 * snapshots, access policy, bridge feedback records, local labels). Nothing here writes. */
import { hashBytes } from "../capture/local-source.ts";
import { sourceEvidence } from "../local-console/curation.ts";
import { ReadingPlanner } from "../local-console/reading-plan.ts";
import type { ReadingFeedback, ReadingPlanView } from "../local-console/reading-types.ts";
import type { LocalConsoleStore } from "../local-console/store.ts";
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

/** Source text and policy inputs for every candidate with a version; unreadable snapshots are skipped. */
export function triageSourcesFor(
  store: LocalConsoleStore,
  view: ReadingPlanView,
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
): TriageItemsDocument | null {
  const view = readPlanView(store, plan);
  if (!view) return null;
  return buildTriageItems({ plan: view.plan, sources: triageSourcesFor(store, view), generatedAt });
}

export function feedbackEventsFor(
  store: LocalConsoleStore,
  plan: string,
): FeedbackEventRow[] | null {
  const view = readPlanView(store, plan);
  if (!view) return null;
  return projectFeedbackEvents({
    bridgeEvents: store.bridgeRecords("feedback_event"),
    localFeedback: view.feedback,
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
    if (!c.version_id) continue;
    const id = itemIdFor(c.canonical_id, c.version_id) ?? c.entry_id;
    idOf.set(c.version_id, id);
    items.push({ item_id: id, selected: c.selected });
  }
  const labels: CompareLabel[] = [];
  for (const f of view.feedback as ReadingFeedback[]) {
    const id = idOf.get(f.version_id);
    if (id) labels.push({ item_id: id, decision: f.decision, stage: f.stage });
  }
  return { items, labels };
}
