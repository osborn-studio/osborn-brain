import Ajv from "ajv";

import providerPolicySchema from "../../config/provider-policy.schema.json" with { type: "json" };

export const SENSITIVITIES = ["public", "internal", "sensitive", "restricted"] as const;
export const PROVIDER_POLICIES = [
  "cloud_allowed",
  "cloud_redacted",
  "local_only",
  "blocked",
] as const;
export const PROVIDER_TARGETS = ["cloud", "local"] as const;
export const PROVIDER_PURPOSES = [
  "embedding",
  "query",
  "dream",
  "score",
  "curate",
  "synthesize",
] as const;

export type Sensitivity = (typeof SENSITIVITIES)[number];
export type ProviderPolicy = (typeof PROVIDER_POLICIES)[number];
export type ProviderTarget = (typeof PROVIDER_TARGETS)[number];
export type ProviderPurpose = (typeof PROVIDER_PURPOSES)[number];

export interface ContentPolicy {
  readonly sensitivity: Sensitivity;
  readonly provider_policy: ProviderPolicy;
}

export interface ProviderCallInput {
  readonly policy: ContentPolicy;
  readonly target: ProviderTarget;
  readonly purpose: ProviderPurpose;
  readonly providerAvailable: boolean;
  readonly redactionApplied: boolean;
  readonly modelId: string;
  readonly inputObjectIds: readonly string[];
  readonly traceId: string;
}

export type ProviderPolicyReason =
  | "blocked_by_policy"
  | "cloud_redaction_required"
  | "invalid_policy_combination"
  | "invalid_request_metadata"
  | "local_only"
  | "policy_allows"
  | "provider_unavailable"
  | "restricted_data";

export interface ProviderAuditRecord {
  readonly trace_id: string | null;
  readonly decision: "allow" | "deny";
  readonly reason: ProviderPolicyReason;
  readonly sensitivity: Sensitivity | "unknown";
  readonly provider_policy: ProviderPolicy | "unknown";
  readonly provider_target: ProviderTarget | null;
  readonly purpose: ProviderPurpose | null;
  readonly model_id: string | null;
  readonly input_object_ids: readonly string[];
  readonly redaction_applied: boolean;
}

export interface ProviderPolicyDecision {
  readonly decision: "allow" | "deny";
  readonly reason: ProviderPolicyReason;
  readonly route: ProviderTarget | null;
  readonly redaction_required: boolean;
  readonly audit: ProviderAuditRecord;
}

export interface ProviderInvocationResult<T> {
  readonly policy: ProviderPolicyDecision;
  readonly provider_called: boolean;
  readonly value: T | null;
}

export interface IngestPolicyDecision {
  readonly decision: "allow" | "deny";
  readonly reason:
    | "ingest_allowed"
    | "invalid_sensitivity"
    | "restricted_not_ingested"
    | "sensitive_sources_disabled";
}

export interface RemoteLogPolicy {
  readonly allowed: boolean;
  readonly max_detail: "none" | "redacted_metadata" | "trace_metadata";
  readonly body_allowed: false;
}

export type SecurityPolicyErrorCode = "invalid_content_policy";

export class SecurityPolicyError extends Error {
  constructor(
    readonly code: SecurityPolicyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SecurityPolicyError";
  }
}

const ajv = new Ajv({ allErrors: true, strict: true });
const validatePolicy = ajv.compile<ContentPolicy>(providerPolicySchema);
const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const traceIdPattern = /^trc_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const canonicalIdPattern = /^cnt_[0-9A-HJKMNP-TV-Z]{26}$/;

export function validateContentPolicy(value: unknown): ContentPolicy {
  if (!validatePolicy(value)) {
    throw new SecurityPolicyError("invalid_content_policy", "Invalid content policy.");
  }
  return value;
}

export function evaluateProviderCall(input: ProviderCallInput): ProviderPolicyDecision {
  if (!validatePolicy(input.policy)) {
    return decision(input, "deny", "invalid_policy_combination");
  }
  if (!hasValidRequestMetadata(input)) {
    return decision(input, "deny", "invalid_request_metadata");
  }
  if (input.policy.sensitivity === "restricted") {
    return decision(input, "deny", "restricted_data");
  }
  if (input.policy.provider_policy === "blocked") {
    return decision(input, "deny", "blocked_by_policy");
  }
  if (input.target === "cloud" && input.policy.provider_policy === "local_only") {
    return decision(input, "deny", "local_only");
  }
  if (
    input.target === "cloud" &&
    input.policy.provider_policy === "cloud_redacted" &&
    !input.redactionApplied
  ) {
    return decision(input, "deny", "cloud_redaction_required");
  }
  if (!input.providerAvailable) {
    return decision(input, "deny", "provider_unavailable");
  }
  return decision(input, "allow", "policy_allows");
}

export async function executeProviderCall<T>(
  input: ProviderCallInput,
  invoke: () => Promise<T>,
): Promise<ProviderInvocationResult<T>> {
  const policy = evaluateProviderCall(input);
  if (policy.decision !== "allow") {
    return { policy, provider_called: false, value: null };
  }
  return { policy, provider_called: true, value: await invoke() };
}

export function evaluateIngestPolicy(
  sensitivity: Sensitivity,
  options: { readonly sensitiveSourcesEnabled: boolean },
): IngestPolicyDecision {
  if (!isSensitivity(sensitivity)) {
    return { decision: "deny", reason: "invalid_sensitivity" };
  }
  if (sensitivity === "restricted") {
    return { decision: "deny", reason: "restricted_not_ingested" };
  }
  if (sensitivity === "sensitive" && options.sensitiveSourcesEnabled !== true) {
    return { decision: "deny", reason: "sensitive_sources_disabled" };
  }
  return { decision: "allow", reason: "ingest_allowed" };
}

export function evaluateRemoteLogPolicy(sensitivity: Sensitivity): RemoteLogPolicy {
  if (!isSensitivity(sensitivity) || sensitivity === "restricted") {
    return { allowed: false, max_detail: "none", body_allowed: false };
  }
  if (sensitivity === "sensitive") {
    return { allowed: true, max_detail: "trace_metadata", body_allowed: false };
  }
  return { allowed: true, max_detail: "redacted_metadata", body_allowed: false };
}

function decision(
  input: ProviderCallInput,
  outcome: "allow" | "deny",
  reason: ProviderPolicyReason,
): ProviderPolicyDecision {
  const target = isProviderTarget(input.target) ? input.target : null;
  const purpose = isProviderPurpose(input.purpose) ? input.purpose : null;
  const sensitivity = isSensitivity(input.policy?.sensitivity)
    ? input.policy.sensitivity
    : "unknown";
  const providerPolicy = isProviderPolicy(input.policy?.provider_policy)
    ? input.policy.provider_policy
    : "unknown";
  const modelId =
    typeof input.modelId === "string" && modelIdPattern.test(input.modelId) ? input.modelId : null;
  const traceId =
    typeof input.traceId === "string" && traceIdPattern.test(input.traceId) ? input.traceId : null;
  const objectIds = hasValidObjectIds(input.inputObjectIds) ? [...input.inputObjectIds] : [];
  const redactionRequired = target === "cloud" && providerPolicy === "cloud_redacted";

  return {
    decision: outcome,
    reason,
    route: outcome === "allow" ? target : null,
    redaction_required: redactionRequired,
    audit: {
      trace_id: traceId,
      decision: outcome,
      reason,
      sensitivity,
      provider_policy: providerPolicy,
      provider_target: target,
      purpose,
      model_id: modelId,
      input_object_ids: objectIds,
      redaction_applied: input.redactionApplied === true,
    },
  };
}

function hasValidRequestMetadata(input: ProviderCallInput): boolean {
  return (
    isProviderTarget(input.target) &&
    isProviderPurpose(input.purpose) &&
    typeof input.providerAvailable === "boolean" &&
    typeof input.redactionApplied === "boolean" &&
    typeof input.modelId === "string" &&
    modelIdPattern.test(input.modelId) &&
    typeof input.traceId === "string" &&
    traceIdPattern.test(input.traceId) &&
    hasValidObjectIds(input.inputObjectIds)
  );
}

function hasValidObjectIds(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 100 &&
    new Set(value).size === value.length &&
    value.every((id) => typeof id === "string" && canonicalIdPattern.test(id))
  );
}

function isSensitivity(value: unknown): value is Sensitivity {
  return typeof value === "string" && SENSITIVITIES.includes(value as Sensitivity);
}

function isProviderPolicy(value: unknown): value is ProviderPolicy {
  return typeof value === "string" && PROVIDER_POLICIES.includes(value as ProviderPolicy);
}

function isProviderTarget(value: unknown): value is ProviderTarget {
  return typeof value === "string" && PROVIDER_TARGETS.includes(value as ProviderTarget);
}

function isProviderPurpose(value: unknown): value is ProviderPurpose {
  return typeof value === "string" && PROVIDER_PURPOSES.includes(value as ProviderPurpose);
}
