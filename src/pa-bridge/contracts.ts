// Frozen PA contract: 182e384e61e527ee31750bebcc30cf85676b7ef2.
// pa-jcs/1.0 and directory checks ported from S1; see config/pa-bridge/PROVENANCE.md.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import Ajv, { type ValidateFunction } from "ajv";
import schema from "../../config/pa-bridge/contracts.schema.json";

export type BrainResultEnvelope = {
  baseline_method_version: string;
  content_sha256: string;
  display_payload_ref: string | null;
  evaluation_mode: "baseline" | "fixture" | "shadow" | "assisted";
  evaluation_period_id: string;
  exposure_refs: string[];
  exposure_status: "independent" | "assisted_exposed" | "unknown";
  extensions?: Record<string, unknown>;
  generated_at: string;
  owner_scope: Scope;
  previous_revision_id: string | null;
  reference_manifest_ref: string;
  result_id: string;
  result_kind: string;
  review_status: "pending" | "accepted" | "rejected";
  reviewed_by: string | null;
  revision_id: string;
  rights_policy_ref: string;
  schema_version: "1.0";
  source_refs: SourceRef[];
  validity: "current" | "stale" | "withdrawn" | "unknown";
};

export type FeedbackEnvelope = {
  actor_ref: string;
  brain_canonical_id?: string | null;
  event_id: string;
  event_type:
    | "knowledge.read"
    | "knowledge.unread"
    | "knowledge.starred"
    | "knowledge.unstarred"
    | "knowledge.archived"
    | "knowledge.unarchived"
    | "source.withdrawn"
    | "scope.revoked"
    | "rights.changed"
    | "reading.value.worth_reading"
    | "reading.value.defer"
    | "reading.value.not_relevant"
    | "reading.value.changed_view"
    | "reading.value.action_taken";
  extensions?: Record<string, unknown>;
  history_completeness: "complete" | "partial" | "unknown";
  idempotency_key: string;
  occurred_at: string;
  origin: "pa_reader";
  owner_scope: Scope;
  pa_item_id: string | null;
  phase?: string;
  plan_id: null;
  producer: "pa";
  producer_sequence: number;
  reason?: string;
  received_at: string;
  revision_ref?: string | null;
  rubric_version?: string;
  schema_name: "feedback-envelope";
  schema_version: "1.0";
  semantic_version: "1.0";
  source_ref: SourceRef | null;
  state_after: {
    archived_at: string | null;
    read_at: string | null;
    rights_policy_ref: string | null;
    scope_revoked: boolean;
    starred_at: string | null;
    withdrawn_at: string | null;
  };
  state_revision: number;
  supersedes_event_id?: string | null;
};

export type Manifest = {
  contract_digest: string;
  created_at: string;
  export_policy_ref: string;
  extensions?: Record<string, unknown>;
  history_completeness: "complete" | "partial" | "unknown";
  owner_scope: Scope;
  pack_id: string;
  payload_digest: string;
  payload_manifest: {
    extensions?: Record<string, unknown>;
    media_type: string;
    relative_path: string;
    sha256: string;
    size_bytes: number;
  }[];
  producer_commit: string;
  producer_system: "pa";
  schema_name: "pa-source-pack";
  schema_version: "1.0";
  source_cutoff_at: string;
};

export type ProcessingGrant = {
  basis_ref: string;
  confirmed_at: string;
  confirmed_by: string;
  extensions?: Record<string, unknown>;
  grant_id: string;
  input_selector: {
    domains: string[];
    extensions?: Record<string, unknown>;
    source_ids: string[];
  };
  purpose:
    | "local_brain_processing"
    | "pa_reader_display"
    | "alpha_research_import"
    | "external_model_processing";
  recipient_system: string;
  scope: Scope;
  valid_until: string;
};

export type RightsPolicy = {
  allowed_processors: string[];
  approved_at: string;
  approved_by: string;
  basis_ref: string;
  classification: "unknown" | "public" | "licensed" | "private";
  extensions?: Record<string, unknown>;
  external_processing: "deny" | "allowlisted";
  owner_scope: Scope;
  policy_id: string;
  redistribution: "unknown" | "denied" | "allowed";
  valid_until: string;
  version: "1.0";
};

export type Scope = {
  extensions?: Record<string, unknown>;
  user_id: string;
  workspace_id: string | null;
};

export type SourceRecord = {
  archived_at: string | null;
  extensions?: Record<string, unknown>;
  grant: ProcessingGrant;
  history_completeness: "complete" | "partial" | "unknown";
  rights: RightsPolicy;
  source_ref: SourceRef;
  source_version: SourceVersion;
  withdrawn_at: string | null;
};

export type SourceRef = {
  extensions?: Record<string, unknown>;
  owner_scope: Scope;
  owner_system: "pa";
  raw_sha256: string | null;
  source_id: string;
  version_id: string;
};

export type SourceVersion = {
  canonical_uri: string | null;
  event_time: string | null;
  extensions?: Record<string, unknown>;
  extraction_status: "available" | "content_unavailable";
  first_observed_at: string;
  ingested_at: string;
  media_type: "text/plain; charset=utf-8";
  normalization_version: "pa-text/1.0";
  normalized_text_sha256: string | null;
  public_available_at: string | null;
  public_time_basis: string | null;
  published_at: string | null;
  raw_basis: "captured_text_utf8";
  raw_sha256: string | null;
  rights_policy_ref: string;
  snapshot_ref: "snapshots/raw.txt" | null;
  source_id: string;
  supersedes_version_id: string | null;
  time_unknown_reason: string;
  version_id: string;
};

export { schema };
export type SourceManifest = Manifest;
export interface TrustedConfig {
  rights: RightsPolicy;
  grant: ProcessingGrant;
}
export interface VerificationOptions {
  trustedConfig: TrustedConfig;
  scope: Scope;
  purpose: ProcessingGrant["purpose"];
  recipient: string;
  now?: Date;
}
export interface VerifiedSourcePack {
  status: "accepted";
  payload_digest: string;
  source_ref: SourceRef;
  content_status: SourceVersion["extraction_status"];
  history_completeness: Manifest["history_completeness"];
  manifest: Manifest;
  record: SourceRecord;
  raw_bytes: Buffer | null;
  raw_text: string | null;
}
export type PackFiles = Record<string, Buffer | string>;
export const JSON_PROFILE = "pa-jcs/1.0";
export const MAX_FILES = 128;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_JSON_BYTES = MAX_FILE_BYTES;
export const MAX_PACK_BYTES = 4 * 1024 * 1024;
export const MAX_SOURCE_BYTES = 1024 * 1024;
export const FROZEN_CONTRACT_DIGEST =
  "0332392777529977ded8d4bb7aa7726b1709cd3215f7c5a59933349b89109a35";

export function fail(code: string, recovery = "Check the source and retry."): never {
  throw Object.assign(new Error(code), { code, recovery });
}
function unicode(value: string): string {
  if (!value.isWellFormed()) fail("invalid_schema");
  return value;
}
// RFC 8785 subset frozen by PA: UTF-16 ordering, ECMAScript serialization, no normalization.
export function canonicalize(value: unknown, depth = 0): string {
  if (depth > 32) fail("input_limit");
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(unicode(value));
  if (typeof value === "number") {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
      fail("invalid_schema");
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${Array.from(value, (v) => canonicalize(v, depth + 1)).join(",")}]`;
  if (typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    fail("invalid_schema");
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((k) => `${JSON.stringify(unicode(k))}:${canonicalize(object[k], depth + 1)}`)
    .join(",")}}`;
}
export const sha256 = (bytes: string | Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");
export const digest = (value: unknown): string => sha256(canonicalize(value));

// Ordinary JSON.parse is used only for an individual token; it cannot discard object keys.
export function parseStrict(input: string | Uint8Array): unknown {
  const bytes = Buffer.from(input);
  if (bytes.length > MAX_JSON_BYTES) fail("input_limit");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    fail("invalid_schema");
  }
  let i = 0;
  const ws = () => {
    while (/[\x20\t\r\n]/.test(text[i] || "\0")) i++;
  };
  function string(): string {
    const start = i++;
    while (i < text.length) {
      if (text[i] === "\\") {
        i += 2;
        continue;
      }
      if (text[i++] === '"') {
        try {
          return unicode(JSON.parse(text.slice(start, i)));
        } catch {
          fail("invalid_schema");
        }
      }
    }
    fail("invalid_schema");
  }
  function value(depth: number): unknown {
    if (depth > 32) fail("input_limit");
    ws();
    if (text[i] === '"') return string();
    if (text[i] === "{" || text[i] === "[") {
      const isObject = text[i++] === "{";
      const end = isObject ? "}" : "]";
      const object: Record<string, unknown> = Object.create(null);
      const array: unknown[] = [];
      const result = isObject ? object : array;
      ws();
      if (text[i] === end) {
        i++;
        return result;
      }
      while (i < text.length) {
        ws();
        let key = "";
        if (isObject) {
          if (text[i] !== '"') fail("invalid_schema");
          key = string();
          if (Object.hasOwn(object, key)) fail("duplicate_key");
          ws();
          if (text[i++] !== ":") fail("invalid_schema");
        }
        const v = value(depth + 1);
        if (isObject) object[key] = v;
        else array.push(v);
        ws();
        const separator = text[i++];
        if (separator === end) return result;
        if (separator !== ",") fail("invalid_schema");
      }
      fail("invalid_schema");
    }
    const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
      text.slice(i),
    );
    if (!match) fail("invalid_schema");
    i += match[0].length;
    const v: unknown = JSON.parse(match[0]);
    canonicalize(v);
    return v;
  }
  const result = value(0);
  ws();
  if (i !== text.length) fail("invalid_schema");
  return result;
}

export const CONTRACT_DIGEST = digest(schema);
if (CONTRACT_DIGEST !== FROZEN_CONTRACT_DIGEST) fail("contract_digest_mismatch");
const ajv = new Ajv({ strict: true });
ajv.addFormat(
  "utc-rfc3339",
  (value: string) =>
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 19) === value.slice(0, 19),
);
ajv.addSchema(schema);
const checks = new Map<string, ValidateFunction>();
export function validate<T = unknown>(name: keyof typeof schema.$defs, value: unknown): T {
  canonicalize(value);
  let check = checks.get(name);
  if (!check) {
    check = ajv.compile({ $ref: `${schema.$id}#/$defs/${name}` });
    checks.set(name, check);
  }
  if (!check(value)) fail("invalid_schema", `Validate ${name} against pa-bridge/1.0.`);
  return value as T;
}
export function safePath(relative: string): string {
  if (
    typeof relative !== "string" ||
    relative.length > 160 ||
    !/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*\.[a-z0-9]+$/.test(relative)
  )
    fail("invalid_path");
  return relative;
}
const same = (a: unknown, b: unknown): boolean => canonicalize(a) === canonicalize(b);
export function authorize(
  input: TrustedConfig & {
    source: SourceVersion;
    scope: Scope;
    purpose: ProcessingGrant["purpose"];
    recipient: string;
    now?: Date;
  },
): void {
  const { rights, grant, source, scope, purpose, recipient, now = new Date() } = input;
  validate("RightsPolicy", rights);
  validate("ProcessingGrant", grant);
  validate("SourceVersion", source);
  validate("Scope", scope);
  if (!same(scope, rights.owner_scope) || !same(scope, grant.scope)) fail("scope_denied");
  if (rights.approved_by !== scope.user_id || grant.confirmed_by !== scope.user_id)
    fail("scope_denied");
  if (grant.purpose !== purpose || grant.recipient_system !== recipient) fail("policy_blocked");
  if (
    rights.classification === "unknown" ||
    rights.redistribution !== "allowed" ||
    !rights.basis_ref ||
    !grant.basis_ref
  )
    fail("policy_blocked");
  if (
    !Number.isFinite(+now) ||
    ![rights.valid_until, grant.valid_until].every(
      (t) => Number.isFinite(Date.parse(t)) && Date.parse(t) > +now,
    ) ||
    ![rights.approved_at, grant.confirmed_at].every(
      (t) => Number.isFinite(Date.parse(t)) && Date.parse(t) <= +now,
    )
  )
    fail("policy_blocked");
  if (
    purpose === "external_model_processing" &&
    (rights.external_processing !== "allowlisted" || !rights.allowed_processors.includes(recipient))
  )
    fail("policy_blocked");
  let domain: string | null = null;
  try {
    const url = new URL(source.canonical_uri ?? "");
    if (["https:", "http:"].includes(url.protocol)) domain = url.hostname;
  } catch {
    /* An explicit source ID can authorize a source without a URL. */
  }
  if (
    !grant.input_selector.source_ids.includes(source.source_id) &&
    !(domain && grant.input_selector.domains.includes(domain))
  )
    fail("scope_denied");
}

// The root must be an operator-selected controlled directory, never an untrusted shared upload.
// No archive extraction, hidden symlinks, hardlinks or unbounded reads are accepted.
export async function readPackDirectory(root: string): Promise<Record<string, Buffer>> {
  if (!(await fs.lstat(root)).isDirectory()) fail("invalid_path");
  const files: Record<string, Buffer> = Object.create(null);
  let total = 0;
  let entries = 0;
  async function visit(dir: string, prefix = ""): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (++entries > MAX_FILES) fail("input_limit");
      const rel = prefix + entry.name;
      const full = path.join(dir, entry.name);
      const stat = await fs.lstat(full);
      if (stat.isSymbolicLink()) fail("invalid_path");
      if (stat.isDirectory()) {
        if (!/^[a-z0-9_-]+$/.test(entry.name) || prefix.split("/").length > 4) fail("invalid_path");
        await visit(full, `${rel}/`);
        continue;
      }
      safePath(rel);
      total += stat.size;
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size > MAX_FILE_BYTES ||
        total > MAX_PACK_BYTES
      )
        fail("input_limit");
      const handle = await fs.open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const current = await handle.stat();
        if (
          current.ino !== stat.ino ||
          current.dev !== stat.dev ||
          current.size !== stat.size ||
          current.nlink !== 1
        )
          fail("invalid_path");
        const buffer = Buffer.alloc(stat.size + 1);
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
          const read = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
          if (read.bytesRead === 0) break;
          bytesRead += read.bytesRead;
        }
        if (bytesRead !== stat.size) fail("input_limit");
        files[rel] = buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    }
  }
  await visit(root);
  return files;
}
export function verifySourcePack(
  files: PackFiles,
  options: VerificationOptions,
): VerifiedSourcePack {
  const paths = Object.keys(files);
  if (paths.length > MAX_FILES) fail("input_limit");
  let total = 0;
  for (const relative of paths) {
    safePath(relative);
    const body = files[relative];
    if (!(typeof body === "string" || Buffer.isBuffer(body))) fail("invalid_schema");
    const size = Buffer.byteLength(body);
    total += size;
    if (size > MAX_FILE_BYTES || total > MAX_PACK_BYTES) fail("input_limit");
  }
  if (!files["manifest.json"]) fail("invalid_schema");
  const untrustedManifest = parseStrict(files["manifest.json"]);
  if (
    untrustedManifest === null ||
    typeof untrustedManifest !== "object" ||
    Array.isArray(untrustedManifest)
  )
    fail("invalid_schema");
  const header = untrustedManifest as Record<string, unknown>;
  if (header.schema_version !== "1.0" || header.schema_name !== "pa-source-pack")
    fail("unsupported_version");
  const manifest = validate<Manifest>("Manifest", untrustedManifest);
  if (
    manifest.contract_digest !== CONTRACT_DIGEST ||
    manifest.payload_digest !== digest(manifest.payload_manifest)
  )
    fail("hash_mismatch");
  const listed = new Set<string>();
  let previousPath = "";
  for (const entry of manifest.payload_manifest) {
    const relative = safePath(entry.relative_path);
    if (
      relative <= previousPath ||
      relative === "manifest.json" ||
      listed.has(relative) ||
      !Object.hasOwn(files, relative)
    )
      fail("invalid_schema");
    previousPath = relative;
    listed.add(relative);
    const body = files[relative];
    if (
      body === undefined ||
      Buffer.byteLength(body) !== entry.size_bytes ||
      sha256(body) !== entry.sha256
    )
      fail("hash_mismatch");
    if (
      entry.media_type !==
      (relative.endsWith(".json") ? "application/json" : "text/plain; charset=utf-8")
    )
      fail("invalid_schema");
  }
  if (listed.size + 1 !== paths.length || !listed.has("source.json")) fail("invalid_schema");
  const recordBytes = files["source.json"];
  if (recordBytes === undefined) fail("invalid_schema");
  const record = validate<SourceRecord>("SourceRecord", parseStrict(recordBytes));
  const { source_ref: ref, source_version: version } = record;
  if (
    !same(ref.owner_scope, manifest.owner_scope) ||
    ref.source_id !== version.source_id ||
    ref.version_id !== version.version_id ||
    ref.raw_sha256 !== version.raw_sha256 ||
    version.rights_policy_ref !== record.rights.policy_id ||
    manifest.export_policy_ref !== record.grant.grant_id ||
    manifest.source_cutoff_at !== version.ingested_at ||
    manifest.history_completeness !== record.history_completeness
  )
    fail("invalid_schema");
  let rawBytes: Buffer | null = null;
  let rawText: string | null = null;
  if (version.extraction_status === "available") {
    if (
      version.snapshot_ref !== "snapshots/raw.txt" ||
      !listed.has(version.snapshot_ref) ||
      listed.size !== 2
    )
      fail("invalid_schema");
    const sourceBytes = files[version.snapshot_ref];
    if (sourceBytes === undefined) fail("invalid_schema");
    rawBytes = Buffer.from(sourceBytes);
    if (rawBytes.length > MAX_SOURCE_BYTES) fail("input_limit");
    try {
      rawText = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    } catch {
      fail("invalid_schema");
    }
    if (
      sha256(rawBytes) !== version.raw_sha256 ||
      sha256(rawText.replace(/\r\n?/g, "\n")) !== version.normalized_text_sha256
    )
      fail("hash_mismatch");
  } else if (
    listed.size !== 1 ||
    version.snapshot_ref !== null ||
    version.raw_sha256 !== null ||
    version.normalized_text_sha256 !== null
  )
    fail("invalid_schema");
  if (record.withdrawn_at) fail("source_withdrawn");
  if (
    !options?.trustedConfig ||
    !same(record.rights, options.trustedConfig.rights) ||
    !same(record.grant, options.trustedConfig.grant)
  )
    fail("policy_blocked");
  if (!same(ref.owner_scope, options.scope)) fail("scope_denied");
  authorize({
    ...options.trustedConfig,
    source: version,
    scope: options.scope,
    purpose: options.purpose,
    recipient: options.recipient,
    ...(options.now ? { now: options.now } : {}),
  });
  return {
    status: "accepted",
    payload_digest: manifest.payload_digest,
    source_ref: ref,
    content_status: version.extraction_status,
    history_completeness: manifest.history_completeness,
    manifest,
    record,
    raw_bytes: rawBytes,
    raw_text: rawText,
  };
}
export async function verifySourcePackDirectory(
  root: string,
  options: VerificationOptions,
): Promise<VerifiedSourcePack> {
  return verifySourcePack(await readPackDirectory(root), options);
}
