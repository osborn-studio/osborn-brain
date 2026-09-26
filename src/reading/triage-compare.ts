import { createHash } from "node:crypto";
import { canonicalJson } from "../wiki/source-pack.ts";

/** Identity of an items document, exactly as Alpha computes it: everything but the timestamp. */
export function itemsHash(doc: Record<string, unknown>): string {
  const { generated_at: _ignored, ...rest } = doc;
  return createHash("sha256").update(canonicalJson(rest), "utf8").digest("hex");
}

/** Comparison of three views of the same reading plan: local-reading-v2 selection, Jev shadow
 * triage and owner labels, per stage, every rate with its denominator. Pure; writes nothing. */

export interface CompareItem {
  readonly item_id: string;
  readonly selected: boolean;
}
export interface CompareLabel {
  readonly item_id: string;
  readonly decision: "worth_reading" | "defer" | "not_relevant";
  readonly stage: "before_reading" | "after_reading";
}
export interface TriageAnswersLike {
  readonly answers: readonly {
    readonly item_id: string;
    readonly triage: "read" | "skip" | "abstain";
  }[];
}
export interface Ratio {
  readonly k: number;
  readonly n: number;
  readonly rate: number | null;
}
export interface StageComparison {
  readonly stage: "pre_read" | "post_read";
  readonly labelled: number;
  readonly sets: { local_selected: number; jev_read: number; owner_worth: number };
  readonly overlap: { local_and_owner: number; jev_and_owner: number; local_and_jev: number };
  /** Owner-worth items not chosen; denominator |owner_worth|. */
  readonly missed: { local: Ratio; jev: Ratio };
  /** Chosen items the owner labelled as not worth (defer / not_relevant); denominator = chosen items with a label. */
  readonly false_selection: { local: Ratio; jev: Ratio };
  /** Owner-worth items that Jev never judged (excluded or unjudged). */
  readonly unjudged_worth: number;
}
export interface TriageReport {
  readonly totals: {
    items: number;
    excluded: number;
    judged: number;
    unjudged: number;
    abstained: number;
  };
  readonly stages: StageComparison[];
}

const ratio = (k: number, n: number): Ratio => ({
  k,
  n,
  rate: n === 0 ? null : Math.round((k / n) * 1e6) / 1e6,
});

export function compareTriage(input: {
  items: readonly CompareItem[];
  excluded: readonly { item_id: string; reason: string }[];
  answers: TriageAnswersLike;
  labels: readonly CompareLabel[];
}): TriageReport {
  const ids = new Set(input.items.map((i) => i.item_id));
  const local = new Set(input.items.filter((i) => i.selected).map((i) => i.item_id));
  const triage = new Map<string, "read" | "skip" | "abstain">();
  for (const a of input.answers.answers) if (ids.has(a.item_id)) triage.set(a.item_id, a.triage);
  const jev = new Set([...triage.entries()].filter(([, t]) => t === "read").map(([id]) => id));
  const stages: StageComparison[] = (["before_reading", "after_reading"] as const).map(
    (stageKey) => {
      const stage = stageKey === "before_reading" ? "pre_read" : "post_read";
      // Latest label per item and stage wins.
      const byItem = new Map<string, CompareLabel["decision"]>();
      for (const l of input.labels)
        if (l.stage === stageKey && ids.has(l.item_id)) byItem.set(l.item_id, l.decision);
      const worth = new Set(
        [...byItem.entries()].filter(([, d]) => d === "worth_reading").map(([id]) => id),
      );
      const notWorth = new Set(
        [...byItem.entries()].filter(([, d]) => d !== "worth_reading").map(([id]) => id),
      );
      const inter = (a: Set<string>, b: Set<string>) => [...a].filter((x) => b.has(x)).length;
      const falseSel = (chosen: Set<string>) => {
        const labelled = [...chosen].filter((x) => byItem.has(x));
        return ratio(labelled.filter((x) => notWorth.has(x)).length, labelled.length);
      };
      return {
        stage,
        labelled: byItem.size,
        sets: { local_selected: local.size, jev_read: jev.size, owner_worth: worth.size },
        overlap: {
          local_and_owner: inter(local, worth),
          jev_and_owner: inter(jev, worth),
          local_and_jev: inter(local, jev),
        },
        missed: {
          local: ratio(worth.size - inter(local, worth), worth.size),
          jev: ratio(worth.size - inter(jev, worth), worth.size),
        },
        false_selection: { local: falseSel(local), jev: falseSel(jev) },
        unjudged_worth: [...worth].filter((x) => !triage.has(x)).length,
      };
    },
  );
  return {
    totals: {
      items: input.items.length,
      excluded: input.excluded.length,
      judged: triage.size,
      unjudged: input.items.length - triage.size,
      abstained: [...triage.values()].filter((t) => t === "abstain").length,
    },
    stages,
  };
}

const kn = (r: Ratio) => `${r.k}/${r.n}${r.rate === null ? "" : ` (${Math.round(r.rate * 100)}%)`}`;

export function renderTriageMarkdown(report: TriageReport): string {
  const t = report.totals;
  const lines = [
    "# 阅读分诊对照",
    "",
    `条目 ${t.items}；策略排除：${t.excluded}；Jev 已判 ${t.judged}、未判 ${t.unjudged}、弃权 ${t.abstained}。`,
    "",
  ];
  for (const s of report.stages) {
    lines.push(
      `## ${s.stage === "pre_read" ? "读前" : "读后"}`,
      "",
      `- 有标签条目：${s.labelled}；本地选中 ${s.sets.local_selected}，Jev read ${s.sets.jev_read}，操作员 worth_reading ${s.sets.owner_worth}`,
      `- 交集：本地∩操作员 ${s.overlap.local_and_owner}，Jev∩操作员 ${s.overlap.jev_and_owner}，本地∩Jev ${s.overlap.local_and_jev}`,
      `- 漏选（分母 = worth_reading）：本地 ${kn(s.missed.local)}，Jev ${kn(s.missed.jev)}`,
      `- 误选（分母 = 被选且有标签）：本地 ${kn(s.false_selection.local)}，Jev ${kn(s.false_selection.jev)}`,
      `- worth_reading 但 Jev 未判：${s.unjudged_worth}`,
      "",
    );
  }
  return `${lines.join("\n")}\n`;
}
