import { createHash } from "node:crypto";
import { computePackHash, type SourcePack } from "../../src/wiki/source-pack.ts";

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const uuid = (n: number, kind: "c" | "s") =>
  `${kind === "c" ? "aaaaaaaa" : "bbbbbbbb"}-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const companyId = (n: number) => uuid(n, "c");
export const sourceId = (n: number) => uuid(n, "s");

export interface SyntheticSource {
  readonly n: number;
  readonly company: number;
  readonly text: string;
  readonly version?: string;
  readonly available_at?: string;
}

/** Synthetic pack: `companies` in-scope companies, each source bound to one company. */
export function syntheticPack(options: {
  companies: number;
  sources: readonly SyntheticSource[];
  producer_commit?: string;
}): SourcePack {
  const pack = {
    schema_name: "alpha-wiki-source-pack" as const,
    schema_version: "1.0" as const,
    generated_at: "2026-09-26T12:00:00.000Z",
    producer_commit: options.producer_commit ?? "abcdef1",
    entity_table_version: sha256("synthetic-entity-table"),
    pack_hash: "",
    companies: Array.from({ length: options.companies }, (_, i) => ({
      entity_id: companyId(i + 1),
      names_en: [`Synthetic Company ${i + 1}`],
      names_zh: [`合成公司${i + 1}`],
      aliases: [],
      home_market: "US" as const,
      lei: null,
      tickers: [`SYN${i + 1}`],
      cohort: "synthetic",
    })),
    sources: options.sources.map((s) => ({
      id: sourceId(s.n),
      source_version: s.version ?? "1",
      source_type: "FILING",
      origin_type: null,
      title: `Synthetic filing ${s.n}`,
      url: null,
      author: null,
      published_at: null,
      event_time: null,
      available_at:
        s.available_at ?? `2026-09-${String((s.n % 28) + 1).padStart(2, "0")}T00:00:00.000Z`,
      market: "US" as const,
      trust_level: "HIGH" as const,
      entity_ids: [companyId(s.company)],
      cluster_id: null,
      cluster_first: null,
      content_hash: sha256(s.text),
      raw_text: s.text,
    })),
  };
  return { ...pack, pack_hash: computePackHash(pack) };
}
