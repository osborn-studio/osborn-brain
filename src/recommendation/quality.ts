import type { Quality } from "./types.ts";
export const CONTENT_CONTEXT = "content-eval-v1";
/** Only server-validated, frozen check snapshots may enter here, never client assertions. */
export function deriveCStar(
  q: Quality | null,
  bodyHash: string,
  context: string,
  asOf = "0000-01-01T00:00:00.000Z",
): { level: "H" | "L" | "U"; known: number; reason: string } {
  const unknown = (reason: string) => ({ level: "U" as const, known: 0, reason });
  if (!q) return unknown("SCORE_UNAVAILABLE");
  if (q.body_hash !== bodyHash) return unknown("SOURCE_VERSION_MISMATCH");
  if (q.context_hash !== context) return unknown("CTX_MISMATCH");
  const known: number[] = [];
  for (const id of ["verifiability", "explanatory_depth", "corroboration"]) {
    const ds = q.dimensions.filter((d) => d.id === id);
    if (ds.length !== 1) continue;
    const d = ds[0]!;
    if (d.value === null || !Number.isInteger(d.value) || d.value < 0 || d.value > 3) continue;
    if (id === "explanatory_depth") {
      if (d.scope === "source") known.push(d.value);
      continue;
    }
    if (
      d.scope === "external_check" &&
      d.check_id &&
      q.checks.some(
        (c) =>
          c.id === d.check_id &&
          c.body_hash === bodyHash &&
          c.valid_at <= asOf &&
          asOf < c.expires_at,
      )
    )
      known.push(d.value);
  }
  return {
    level:
      known.length < 2
        ? "U"
        : known.includes(0)
          ? "L"
          : known.reduce((a, b) => a + b, 0) >= 2 * known.length
            ? "H"
            : "L",
    known: known.length,
    reason: known.length < 2 ? "INSUFFICIENT_EVIDENCE" : "MODEL_GRADE_NOT_TRUTH",
  };
}
/** pa-brain-machine/1 has no external check provenance or context registry. Do not infer either. */
export function adaptPaMachineV1Quality(): {
  quality: null;
  reason: "CONTEXT_UNAVAILABLE";
  protocol: "pa-brain-machine/1";
} {
  return { quality: null, reason: "CONTEXT_UNAVAILABLE", protocol: "pa-brain-machine/1" };
}
