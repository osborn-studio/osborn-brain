import { machineDigest, type PaSource, validatePaSource } from "../cloud-machine/projection.ts";
import { type paMachineRequest, UUID } from "../cloud-machine/transport.ts";
import { type BrainArtifact, validateArtifact } from "../local-console/artifacts.ts";
import { articleBody } from "../local-console/source-quality.ts";
import { exactKeys } from "../local-console/store.ts";
import type { ContentPolicy } from "../security/provider-policy.ts";
import { type ReviewInput, validateInput } from "./jev.ts";

/** Trusted runtime adapters must read committed evidence, never model-supplied paths. */
export interface PaQueueOptions {
  owner: string;
  resolve(
    jobId: string,
    artifactId: string,
  ): { source: PaSource; artifact: BrainArtifact; policy: ContentPolicy };
  /** Must fail while recovery/ledger reconciliation is incomplete. Not a cached PA grant. */
  assertRecoveryReady(): void;
  request?: typeof paMachineRequest;
}
export interface PaQueueBinding {
  owner: string;
  jobId: string;
  grantId: string;
  artifactId: string;
  sourceDigest: string;
  artifactDigest: string;
  part: number;
}
export function boundEvidence(options: PaQueueOptions, jobId: string, artifactId: string) {
  options.assertRecoveryReady();
  if (!UUID.test(jobId) || !/^art_[a-f0-9]{64}$/.test(artifactId))
    throw new Error("invalid_shadow_binding");
  const evidence = structuredClone(options.resolve(jobId, artifactId));
  const source = validatePaSource(evidence.source, options.owner);
  const artifact = validateArtifact(evidence.artifact);
  const policy = evidence.policy;
  if (
    policy?.provider_policy !== "cloud_allowed" ||
    !["public", "internal"].includes(policy.sensitivity)
  )
    throw new Error("shadow_policy_denied");
  if (
    source.job_id !== jobId ||
    artifact.artifact_id !== artifactId ||
    artifact.raw_sha256 !== source.pins.body_hash ||
    artifact.byte_length !== Buffer.byteLength(source.body) ||
    artifact.provider_envelope.provider !== "deepseek-api" ||
    artifact.provider_envelope.requested_model !== source.model ||
    artifact.provider_envelope.actual_models.length !== 1 ||
    artifact.provider_envelope.actual_models[0] !== source.model
  )
    throw new Error("shadow_evidence_mismatch");
  const document = articleBody(source.body);
  // All source claims are selected from the validated artifact, never caller-supplied text.
  const claims = artifact.curator_result.claims.filter((c) => c.epistemic_type === "source_claim");
  if (claims.length > 128) throw new Error("shadow_claim_limit");
  if (claims.some((c) => !document.includes(c.quote))) throw new Error("shadow_evidence_mismatch");
  const inputs: ReviewInput[] = [];
  for (let i = 0; i < claims.length; i += 8) {
    const input: ReviewInput = {
      document,
      primaryModel: source.model,
      claims: claims
        .slice(i, i + 8)
        .map((c, j) => ({ id: `claim-${i + j}`, text: c.claim, primaryVerdict: null })),
    };
    validateInput(input);
    inputs.push(input);
  }
  // Parent state may move claimed -> published, but source identity/expiry cannot drift.
  const sourceDigest = machineDigest({
    owner: options.owner,
    jobId,
    pins: source.pins,
    model: source.model,
    recipe: source.recipe,
    expiresAt: source.job.expires_at,
    policy,
  });
  return {
    source,
    artifact,
    policy,
    inputs,
    sourceDigest,
    artifactDigest: machineDigest(artifact),
  };
}
export function readPaBinding(value: unknown): PaQueueBinding {
  const b = value as PaQueueBinding;
  exactKeys(b, [
    "owner",
    "jobId",
    "grantId",
    "artifactId",
    "sourceDigest",
    "artifactDigest",
    "part",
  ]);
  if (
    !UUID.test(b.owner) ||
    !UUID.test(b.jobId) ||
    !UUID.test(b.grantId) ||
    !/^art_[a-f0-9]{64}$/.test(b.artifactId) ||
    !/^[a-f0-9]{64}$/.test(b.sourceDigest) ||
    !/^[a-f0-9]{64}$/.test(b.artifactDigest) ||
    !Number.isInteger(b.part) ||
    b.part < 0 ||
    b.part >= 16
  )
    throw new Error("invalid_shadow_binding");
  return b;
}
export function resolvePaBinding(options: PaQueueOptions, b: PaQueueBinding, input: ReviewInput) {
  if (b.owner !== options.owner) throw new Error("shadow_owner_mismatch");
  const evidence = boundEvidence(options, b.jobId, b.artifactId);
  if (
    b.sourceDigest !== evidence.sourceDigest ||
    b.artifactDigest !== evidence.artifactDigest ||
    !evidence.inputs[b.part] ||
    machineDigest(evidence.inputs[b.part]) !== machineDigest(input)
  )
    throw new Error("shadow_evidence_mismatch");
  return evidence.source;
}
