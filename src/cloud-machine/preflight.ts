import { createHash } from "node:crypto";
import { articleBody } from "../local-console/source-quality.ts";
import { UUID } from "./transport.ts";

export interface BatchCandidate {
  saved_id: string;
  body: string | null;
  body_hash: string | null;
  eligible: boolean;
  has_existing_job: boolean;
}
/** Dry-run classification only: no grants, writes, models, source edits or automatic retries.
 * Production enqueue must re-read owner, pins and permissions; this report is not consent. */
export function planMachineBatch(candidates: BatchCandidate[]) {
  if (!Array.isArray(candidates) || candidates.length > 2000) throw new Error("invalid_batch");
  const seen = new Set<string>();
  return candidates.map((candidate) => {
    if (
      !candidate ||
      !UUID.test(candidate.saved_id) ||
      typeof candidate.eligible !== "boolean" ||
      typeof candidate.has_existing_job !== "boolean"
    )
      throw new Error("invalid_batch");
    const base = {
      saved_id: candidate.saved_id,
      body_hash:
        typeof candidate.body_hash === "string" && /^[a-f0-9]{64}$/.test(candidate.body_hash)
          ? candidate.body_hash
          : null,
    };
    if (seen.has(candidate.saved_id)) return { ...base, state: "duplicate" as const };
    seen.add(candidate.saved_id);
    if (candidate.has_existing_job) return { ...base, state: "existing_job" as const };
    if (!candidate.eligible) return { ...base, state: "ineligible" as const };
    if (typeof candidate.body !== "string" || !candidate.body.trim())
      return { ...base, state: "missing_body" as const };
    if (Buffer.byteLength(candidate.body) > 262144) return { ...base, state: "too_large" as const };
    if (
      typeof candidate.body_hash !== "string" ||
      createHash("sha256").update(candidate.body).digest("hex") !== candidate.body_hash
    )
      return { ...base, state: "source_conflict" as const };
    try {
      articleBody(candidate.body);
    } catch {
      return { ...base, state: "source_boundary" as const };
    }
    return { ...base, state: "candidate" as const };
  });
}
