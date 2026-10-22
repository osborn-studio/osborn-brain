import { hashBytes } from "../capture/local-source.ts";
import { stableJson } from "../local-console/curation.ts";
import type { ProviderEnvelope } from "../local-console/provider.ts";
import type { ArticleReader } from "../local-console/reader.ts";
import { exactKeys } from "../local-console/store.ts";
import { type BrainModel, isBrainModel } from "./models.ts";
import { PA_MACHINE_PROTOCOL, UUID } from "./transport.ts";

export interface PaPins {
  saved_id: string;
  item_id: string;
  revision_id: string;
  body_hash: string;
  capture_epoch: number;
  workspace_id: string | null;
}
export interface PaBound {
  micro_cny: number;
  version: string;
}
export interface PaSource {
  job_id: string;
  /** Protocol 2: PA echoes the tenant it served; it must be the user this tick claimed for. */
  user_id: string;
  /** The attempt this claim row belongs to (`unique(job_id, attempt)`; spec 3.2). */
  attempt: number;
  /** Worst-case spend pinned on the job at enqueue (spec 4); null when PA sent none. */
  bound: PaBound | null;
  pins: PaPins;
  body: string;
  model: BrainModel;
  recipe: typeof PA_MACHINE_PROTOCOL;
  job: {
    id: string;
    user_id: string;
    state: string;
    expires_at: string;
    revoked_at: string | null;
  };
}
const HASH = /^[a-f0-9]{64}$/;
/** Local processing identity of one PA attempt: attempts above 1 never reuse earlier stage states. */
export const processingRevision = (jobId: string, attempt: number) =>
  attempt === 1 ? `pa_${jobId}` : `pa_${jobId}_a${attempt}`;
const BOUND_VERSION = /^[A-Za-z0-9._:-]{1,64}$/;
/**
 * Tenant-bound validation (spec 7.2): the reply must echo the user this worker asked for, and the
 * job must belong to that same user. Any other value is a validation hold, never processed.
 */
export function validatePaSource(value: unknown, user: string): PaSource {
  if (!value || typeof value !== "object") throw new Error("invalid_pa_source");
  const raw = value as Record<string, unknown> & PaSource;
  const s = raw as PaSource;
  try {
    const jobBound = (raw.job as unknown as Record<string, unknown> | undefined) ?? {};
    const boundMicro = jobBound.bound_micro_cny ?? raw.bound_micro_cny;
    const boundVersionValue = jobBound.bound_version ?? raw.bound_version;
    const hasBound = boundMicro !== undefined || boundVersionValue !== undefined;
    if (
      hasBound &&
      (!Number.isSafeInteger(boundMicro) ||
        Number(boundMicro) < 1 ||
        typeof boundVersionValue !== "string" ||
        !BOUND_VERSION.test(boundVersionValue))
    )
      throw new Error();
    if (!Number.isSafeInteger(s.attempt) || s.attempt < 1 || s.attempt > 1000) throw new Error();
    if (s.user_id !== user) throw new Error();
    exactKeys(s.pins, [
      "saved_id",
      "item_id",
      "revision_id",
      "body_hash",
      "capture_epoch",
      "workspace_id",
    ]);
    if (
      !UUID.test(user) ||
      !UUID.test(s.job_id) ||
      s.job?.id !== s.job_id ||
      s.job.user_id !== user ||
      !["claimed", "published"].includes(s.job.state) ||
      s.job.revoked_at !== null ||
      !Number.isFinite(Date.parse(s.job.expires_at)) ||
      Date.parse(s.job.expires_at) <= Date.now() ||
      s.recipe !== PA_MACHINE_PROTOCOL ||
      !isBrainModel(s.model) ||
      ![s.pins.saved_id, s.pins.item_id, s.pins.revision_id].every((x) => UUID.test(x)) ||
      !(s.pins.workspace_id === null || UUID.test(s.pins.workspace_id)) ||
      !Number.isSafeInteger(s.pins.capture_epoch) ||
      s.pins.capture_epoch < 0 ||
      !HASH.test(s.pins.body_hash) ||
      typeof s.body !== "string" ||
      !s.body.trim() ||
      !s.body.isWellFormed() ||
      s.body.includes("\0") ||
      Buffer.byteLength(s.body) > 262144 ||
      hashBytes(s.body) !== s.pins.body_hash
    )
      throw new Error();
    return {
      job_id: s.job_id,
      user_id: s.user_id,
      attempt: s.attempt,
      bound: hasBound
        ? { micro_cny: Number(boundMicro), version: String(boundVersionValue) }
        : null,
      pins: structuredClone(s.pins),
      body: s.body,
      model: s.model,
      recipe: s.recipe,
      job: {
        id: s.job.id,
        user_id: s.job.user_id,
        state: s.job.state,
        expires_at: s.job.expires_at,
        revoked_at: s.job.revoked_at,
      },
    };
  } catch {
    throw new Error("invalid_pa_source");
  }
}
export const machineDigest = (value: unknown) => hashBytes(stableJson(value).slice(0, -1));
/** Receives ArticleReader's revalidated view, never raw model JSON or an owner decision. */
export function projectMachineAnalysis(
  source: PaSource,
  view: ReturnType<ArticleReader["read"]>,
  receipts: { score: ProviderEnvelope; curate: ProviderEnvelope },
  producerCommit: string,
) {
  if (
    !/^[a-f0-9]{40}$/.test(producerCommit) ||
    view.source_text !== source.body ||
    hashBytes(view.source_text) !== source.pins.body_hash ||
    view.provenance.processing_revision !== processingRevision(source.job_id, source.attempt) ||
    view.semantic_support !== "unchecked"
  )
    throw new Error("source_conflict");
  for (const [operation, receipt] of Object.entries(receipts)) {
    if (
      receipt.operation !== (operation === "score" ? "score" : "curate") ||
      receipt.status !== "succeeded" ||
      receipt.provider !== "deepseek-api" ||
      receipt.requested_model !== source.model ||
      receipt.actual_models.length !== 1 ||
      receipt.actual_models[0] !== source.model ||
      !receipt.raw_receipt_hash ||
      !HASH.test(receipt.raw_receipt_hash)
    )
      throw new Error("provider_evidence_unavailable");
  }
  if (
    view.provenance.provider !== "deepseek-api" ||
    view.provenance.scoring.provider !== "deepseek-api" ||
    view.provenance.requested_model !== source.model ||
    view.provenance.scoring.requested_model !== source.model
  )
    throw new Error("provider_evidence_unavailable");
  const text = (value: string, max: number) => {
    if (
      typeof value !== "string" ||
      !value.trim() ||
      !value.isWellFormed() ||
      value.includes("\0") ||
      value.length > max
    )
      throw new Error("output_limit");
    return value;
  };
  const span = (quote: string) => {
    text(quote, 16384);
    const start = source.body.indexOf(quote);
    if (start < 0) throw new Error("citation_invalid");
    const byte_start = Buffer.byteLength(source.body.slice(0, start));
    return { quote, byte_start, byte_end: byte_start + Buffer.byteLength(quote) };
  };
  if (view.claims.length > 128 || view.topics.length > 32 || view.next_actions.length > 32)
    throw new Error("output_limit");
  const dimensions = view.semantic_score.dimensions.map((d) => {
    const evidence =
      d.scope.kind === "source"
        ? { kind: "source", ...span(d.evidence_quote ?? "") }
        : d.scope.kind === "metadata"
          ? { kind: "metadata", basis: text(d.metadata_basis ?? "", 8192) }
          : null;
    if (!evidence) throw new Error("unsupported_external_check");
    return { id: d.id, value: d.value, reason: text(d.reason, 4096), evidence };
  });
  const output = {
    protocol: PA_MACHINE_PROTOCOL,
    job_id: source.job_id,
    pins: source.pins,
    provider: "deepseek-api",
    model: source.model,
    producer_commit: producerCommit,
    generated_at: receipts.curate.finished_at,
    review_status: "unreviewed",
    semantic_support: "unchecked",
    source_completeness: view.source_completeness === "partial" ? "partial" : "unknown",
    cost_usd: null,
    cost_basis: "unknown",
    receipt_hashes: {
      score: receipts.score.raw_receipt_hash,
      curate: receipts.curate.raw_receipt_hash,
    },
    summary: text(view.summary, 16384),
    topics: view.topics.map((x) => text(x, 128)),
    next_actions: view.next_actions.map((x) => text(x, 2048)),
    conclusion: view.semantic_score.conclusion,
    dimensions,
    claims: view.claims.map((c) => ({
      text: text(c.claim, 4096),
      ...span(c.quote),
      epistemic_type: c.epistemic_type,
    })),
  };
  if (Buffer.byteLength(stableJson(output)) > 1048576) throw new Error("output_limit");
  return output;
}
