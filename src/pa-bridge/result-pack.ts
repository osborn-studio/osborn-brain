import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import Ajv from "ajv";
import resultSchema from "../../config/pa-bridge/result-pack.schema.json";
import {
  type BrainResultEnvelope,
  CONTRACT_DIGEST,
  canonicalize,
  digest,
  fail,
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_PACK_BYTES,
  type Manifest,
  type ProcessingGrant,
  parseStrict,
  type RightsPolicy,
  readPackDirectory,
  type Scope,
  type SourceRef,
  safePath,
  sha256,
  type TrustedConfig,
  validate,
} from "./contracts.ts";

export interface ResultReferences {
  schema_name: "brain-reference-manifest";
  schema_version: "1.0";
  sources: {
    source_ref: SourceRef;
    rights_policy_ref: string;
    rights_policy_version: string;
    grant_id: string;
  }[];
  claims: {
    claim_id: string;
    text: string | null;
    source_ref: SourceRef;
    span: { normalized_text_sha256: string; unit: "utf8_bytes"; start: number; end: number };
    quote: string | null;
  }[];
}
export interface ResearchCandidate {
  candidate_id: string;
  selected_by: string;
  selected_at: string;
  reason: string;
  source_refs: SourceRef[];
  wiki_revision_refs: string[];
  claim_refs: string[];
  entity_candidates: {
    name: string;
    entity_type: "company" | "security" | "unknown";
    verified: false;
  }[];
  thesis_ref: string | null;
  industry_change_note: string | null;
  rights_policy_refs: string[];
  origin_pack_refs: string[];
}
export type ResultManifest = Omit<Manifest, "producer_system" | "schema_name"> & {
  producer_system: "brain";
  schema_name: "brain-result-pack";
};
export interface ResultPackInput {
  result: BrainResultEnvelope;
  displayText: string | null;
  references: ResultReferences;
  researchCandidates: ResearchCandidate[];
  rights: RightsPolicy[];
  grants: ProcessingGrant[];
  producerCommit: string;
  createdAt: string;
  sourceCutoffAt: string;
  exportPolicyRef: string;
  historyCompleteness?: Manifest["history_completeness"];
}
export interface VerifiedResultPack {
  manifest: ResultManifest;
  result: BrainResultEnvelope;
  displayText: string | null;
  references: ResultReferences;
  researchCandidates: ResearchCandidate[];
  rights: RightsPolicy[];
  grants: ProcessingGrant[];
}
export const RESULT_CONTRACT_DIGEST = digest(resultSchema);
export const FROZEN_RESULT_CONTRACT_DIGEST =
  "f787e385e81274eec7b6a89b99b1ee0a459196482bc06d608b63399adf4d8388";
if (RESULT_CONTRACT_DIGEST !== FROZEN_RESULT_CONTRACT_DIGEST) fail("contract_digest_mismatch");
const ajv = new Ajv({ strict: true });
ajv.addFormat(
  "utc-rfc3339",
  (value: string) =>
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 19) === value.slice(0, 19),
);
ajv.addSchema(resultSchema);
const manifestCheck = ajv.compile({ $ref: `${resultSchema.$id}#/$defs/ResultManifest` });
const referencesCheck = ajv.compile({ $ref: `${resultSchema.$id}#/$defs/ReferenceManifest` });
const candidateCheck = ajv.compile({ $ref: `${resultSchema.$id}#/$defs/ResearchCandidate` });
const same = (a: unknown, b: unknown) => canonicalize(a) === canonicalize(b);
const sourceKey = (ref: SourceRef) => canonicalize(ref);

function jsonList<T>(value: unknown, check: (value: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > 128) fail("invalid_schema");
  return value.map(check);
}
function future(value: string, now: Date) {
  return Number.isFinite(+now) && Date.parse(value) > +now;
}
function approved(value: string, now: Date) {
  return Number.isFinite(Date.parse(value)) && Date.parse(value) <= +now;
}

function displayConfig(
  pack: VerifiedResultPack,
  source: ResultReferences["sources"][number],
  now: Date,
): TrustedConfig {
  const rights = pack.rights.find(
    (row) =>
      row.policy_id === source.rights_policy_ref && row.version === source.rights_policy_version,
  );
  const grant = pack.grants.find((row) => row.grant_id === source.grant_id);
  const scope = pack.result.owner_scope;
  if (
    !rights ||
    !grant ||
    rights.classification === "unknown" ||
    rights.redistribution !== "allowed" ||
    rights.approved_by !== scope.user_id ||
    grant.confirmed_by !== scope.user_id ||
    grant.purpose !== "pa_reader_display" ||
    grant.recipient_system !== "pa-reader" ||
    !grant.input_selector.source_ids.includes(source.source_ref.source_id) ||
    !future(rights.valid_until, now) ||
    !future(grant.valid_until, now) ||
    !approved(rights.approved_at, now) ||
    !approved(grant.confirmed_at, now)
  )
    fail("policy_blocked");
  return { rights, grant };
}

function validateLinks(pack: VerifiedResultPack): void {
  const { result, references, manifest } = pack;
  if (
    !same(manifest.owner_scope, result.owner_scope) ||
    result.reference_manifest_ref !== "references.json" ||
    (result.display_payload_ref !== null && result.display_payload_ref !== "display.txt")
  )
    fail("invalid_schema");
  if (
    Date.parse(result.generated_at) > Date.parse(manifest.created_at) ||
    Date.parse(manifest.source_cutoff_at) > Date.parse(manifest.created_at)
  )
    fail("invalid_schema");
  if (result.review_status === "accepted" && result.reviewed_by !== result.owner_scope.user_id)
    fail("scope_denied");
  if (result.exposure_status === "independent" && result.exposure_refs.length > 0)
    fail("invalid_schema");
  if (result.exposure_status === "assisted_exposed" && result.exposure_refs.length === 0)
    fail("invalid_schema");
  const refKeys = new Set(result.source_refs.map(sourceKey));
  if (
    refKeys.size !== result.source_refs.length ||
    references.sources.length !== refKeys.size ||
    new Set(references.sources.map((row) => sourceKey(row.source_ref))).size !== refKeys.size
  )
    fail("invalid_schema");
  for (const ref of result.source_refs)
    if (!same(ref.owner_scope, result.owner_scope)) fail("scope_denied");
  if (
    new Set(pack.rights.map((row) => row.policy_id)).size !== pack.rights.length ||
    new Set(pack.grants.map((row) => row.grant_id)).size !== pack.grants.length
  )
    fail("invalid_schema");
  for (const right of pack.rights)
    if (!same(right.owner_scope, result.owner_scope)) fail("scope_denied");
  for (const grant of pack.grants) if (!same(grant.scope, result.owner_scope)) fail("scope_denied");
  if (
    !pack.rights.some((row) => row.policy_id === result.rights_policy_ref) ||
    !pack.grants.some((row) => row.grant_id === manifest.export_policy_ref)
  )
    fail("invalid_schema");
  for (const source of references.sources) {
    if (
      !refKeys.has(sourceKey(source.source_ref)) ||
      !pack.rights.some(
        (row) =>
          row.policy_id === source.rights_policy_ref &&
          row.version === source.rights_policy_version,
      ) ||
      !pack.grants.some((row) => row.grant_id === source.grant_id)
    )
      fail("invalid_schema");
  }
  const claimIds = new Set<string>();
  for (const claim of references.claims) {
    if (
      claimIds.has(claim.claim_id) ||
      !refKeys.has(sourceKey(claim.source_ref)) ||
      claim.span.end <= claim.span.start ||
      (claim.quote !== null && Buffer.byteLength(claim.quote) !== claim.span.end - claim.span.start)
    )
      fail("invalid_schema");
    claimIds.add(claim.claim_id);
  }
  for (const candidate of pack.researchCandidates) {
    if (
      candidate.selected_by !== result.owner_scope.user_id ||
      candidate.source_refs.some((ref) => !refKeys.has(sourceKey(ref))) ||
      candidate.claim_refs.some((id) => !claimIds.has(id)) ||
      candidate.wiki_revision_refs.some((id) => id !== result.revision_id) ||
      candidate.rights_policy_refs.some(
        (id) => !pack.rights.some((right) => right.policy_id === id),
      ) ||
      (candidate.thesis_ref &&
        (/^(?:\/|file:|[A-Za-z]:[\\/])/.test(candidate.thesis_ref) ||
          candidate.thesis_ref.includes("..")))
    )
      fail("invalid_schema");
  }
  const containsContent =
    pack.displayText !== null ||
    references.claims.some((row) => row.text !== null || row.quote !== null) ||
    pack.researchCandidates.length > 0;
  if (containsContent)
    for (const source of references.sources)
      displayConfig(pack, source, new Date(manifest.created_at));
  if (pack.displayText !== null && sha256(pack.displayText) !== result.content_sha256)
    fail("hash_mismatch");
}

/** File integrity and frozen contract check. This does not trust sender identity or self-issued grants. */
export function verifyResultPack(files: Record<string, Buffer>): VerifiedResultPack {
  const paths = Object.keys(files);
  if (paths.length > MAX_FILES) fail("input_limit");
  let bytes = 0;
  for (const relative of paths) {
    safePath(relative);
    const value = files[relative];
    if (!Buffer.isBuffer(value)) fail("invalid_schema");
    bytes += value.byteLength;
    if (value.byteLength > MAX_FILE_BYTES || bytes > MAX_PACK_BYTES) fail("input_limit");
  }
  if (!files["manifest.json"]) fail("invalid_schema");
  const header = parseStrict(files["manifest.json"]);
  if (!header || typeof header !== "object" || Array.isArray(header)) fail("invalid_schema");
  if (
    (header as ResultManifest).schema_name !== "brain-result-pack" ||
    (header as ResultManifest).schema_version !== "1.0"
  )
    fail("unsupported_version");
  if (!manifestCheck(header)) fail("invalid_schema");
  const manifest = header as ResultManifest;
  if (
    manifest.contract_digest !== RESULT_CONTRACT_DIGEST ||
    manifest.extensions?.["brain.source_contract_digest"] !== CONTRACT_DIGEST ||
    digest(manifest.payload_manifest) !== manifest.payload_digest
  )
    fail("hash_mismatch");
  const listed = new Set<string>();
  let previous = "";
  for (const entry of manifest.payload_manifest) {
    const relative = safePath(entry.relative_path);
    if (
      relative <= previous ||
      relative === "manifest.json" ||
      listed.has(relative) ||
      !Object.hasOwn(files, relative)
    )
      fail("invalid_schema");
    previous = relative;
    listed.add(relative);
    const body = files[relative];
    if (!body || body.byteLength !== entry.size_bytes || sha256(body) !== entry.sha256)
      fail("hash_mismatch");
    if (
      entry.media_type !==
      (relative.endsWith(".json") ? "application/json" : "text/plain; charset=utf-8")
    )
      fail("invalid_schema");
  }
  const required = [
    "result.json",
    "references.json",
    "research-candidates.json",
    "rights.json",
    "grants.json",
  ];
  if (
    listed.size + 1 !== paths.length ||
    required.some((file) => !listed.has(file)) ||
    [...listed].some((file) => !required.includes(file) && file !== "display.txt")
  )
    fail("invalid_schema");
  const read = (file: string) => {
    const body = files[file];
    if (!body) fail("invalid_schema");
    const value = parseStrict(body);
    if (!body.equals(Buffer.from(canonicalize(value)))) fail("noncanonical_json");
    return value;
  };
  const result = validate<BrainResultEnvelope>("BrainResultEnvelope", read("result.json"));
  const rawReferences = read("references.json");
  if (!referencesCheck(rawReferences)) fail("invalid_schema");
  const references = rawReferences as ResultReferences;
  const researchCandidates = jsonList(read("research-candidates.json"), (value) => {
    if (!candidateCheck(value)) fail("invalid_schema");
    return value as ResearchCandidate;
  });
  const rights = jsonList(read("rights.json"), (value) =>
    validate<RightsPolicy>("RightsPolicy", value),
  );
  const grants = jsonList(read("grants.json"), (value) =>
    validate<ProcessingGrant>("ProcessingGrant", value),
  );
  let displayText: string | null = null;
  if (result.display_payload_ref !== null) {
    if (result.display_payload_ref !== "display.txt" || !listed.has("display.txt"))
      fail("invalid_schema");
    try {
      displayText = new TextDecoder("utf-8", { fatal: true }).decode(files["display.txt"]);
    } catch {
      fail("invalid_utf8");
    }
  } else if (listed.has("display.txt")) fail("invalid_schema");
  const pack = { manifest, result, references, researchCandidates, rights, grants, displayText };
  validateLinks(pack);
  return pack;
}

export async function verifyResultPackDirectory(root: string): Promise<VerifiedResultPack> {
  return verifyResultPack(await readPackDirectory(root));
}

/** Writes into a reserved new directory via an atomic rename; never replaces an existing package. */
export async function createResultPack(
  destination: string,
  input: ResultPackInput,
): Promise<VerifiedResultPack> {
  const files: Record<string, Buffer> = Object.create(null);
  for (const [name, value] of Object.entries({
    "result.json": input.result,
    "references.json": input.references,
    "research-candidates.json": input.researchCandidates,
    "rights.json": input.rights,
    "grants.json": input.grants,
  }))
    files[name] = Buffer.from(canonicalize(value));
  if (input.displayText !== null) {
    if (!input.displayText.isWellFormed()) fail("invalid_utf8");
    files["display.txt"] = Buffer.from(input.displayText);
  }
  const entries = Object.keys(files)
    .sort()
    .map((relative) => {
      const body = files[relative];
      if (!body) fail("invalid_schema");
      return {
        relative_path: relative,
        media_type: relative.endsWith(".json") ? "application/json" : "text/plain; charset=utf-8",
        size_bytes: body.byteLength,
        sha256: sha256(body),
      };
    });
  const manifest: ResultManifest = {
    schema_name: "brain-result-pack",
    schema_version: "1.0",
    pack_id: randomUUID(),
    producer_system: "brain",
    producer_commit: input.producerCommit,
    owner_scope: input.result.owner_scope,
    created_at: input.createdAt,
    source_cutoff_at: input.sourceCutoffAt,
    payload_manifest: entries,
    contract_digest: RESULT_CONTRACT_DIGEST,
    payload_digest: digest(entries),
    export_policy_ref: input.exportPolicyRef,
    history_completeness: input.historyCompleteness ?? "unknown",
    extensions: { "brain.source_contract_digest": CONTRACT_DIGEST },
  };
  files["manifest.json"] = Buffer.from(canonicalize(manifest));
  const verified = verifyResultPack(files);
  const target = path.resolve(destination);
  const parent = path.dirname(target);
  if ((await fs.lstat(parent)).isSymbolicLink()) fail("invalid_path");
  try {
    await fs.mkdir(target, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("destination_exists");
    throw error;
  }
  const reserved = await fs.lstat(target);
  let stage: string | null = null;
  try {
    stage = await fs.mkdtemp(path.join(parent, ".brain-result-stage-"));
    await fs.chmod(stage, 0o700);
    for (const [name, body] of Object.entries(files)) {
      const handle = await fs.open(path.join(stage, name), "wx", 0o600);
      try {
        await handle.writeFile(body);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    const current = await fs.lstat(target);
    if (
      current.ino !== reserved.ino ||
      current.dev !== reserved.dev ||
      (await fs.readdir(target)).length !== 0
    )
      fail("destination_changed");
    await fs.rename(stage, target);
    stage = null;
    const directory = await fs.open(parent, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    return verified;
  } catch (error) {
    if (stage) await fs.rm(stage, { recursive: true, force: true });
    const current = await fs.lstat(target).catch(() => null);
    if (
      current &&
      current.ino === reserved.ino &&
      current.dev === reserved.dev &&
      (await fs.readdir(target)).length === 0
    )
      await fs.rmdir(target);
    throw error;
  }
}

/** PA passes server-resolved scope and explicitly trusted display configs; package grants alone confer no access. */
export function requireDailyBaseline(
  pack: VerifiedResultPack,
  options: { ownerScope: Scope; now: Date; trustedDisplayConfigs: TrustedConfig[] },
): string {
  const { result } = pack;
  if (
    result.evaluation_mode !== "baseline" ||
    result.exposure_status !== "independent" ||
    result.review_status !== "accepted" ||
    result.validity !== "current" ||
    pack.displayText === null
  )
    fail("not_daily_baseline");
  if (!same(options.ownerScope, result.owner_scope)) fail("scope_denied");
  const payloads: Record<string, Buffer> = {
    "result.json": Buffer.from(canonicalize(pack.result)),
    "references.json": Buffer.from(canonicalize(pack.references)),
    "research-candidates.json": Buffer.from(canonicalize(pack.researchCandidates)),
    "rights.json": Buffer.from(canonicalize(pack.rights)),
    "grants.json": Buffer.from(canonicalize(pack.grants)),
    "display.txt": Buffer.from(pack.displayText),
  };
  for (const entry of pack.manifest.payload_manifest) {
    const body = payloads[entry.relative_path];
    if (!body || sha256(body) !== entry.sha256 || body.length !== entry.size_bytes)
      fail("hash_mismatch");
  }
  validateLinks(pack);
  for (const source of pack.references.sources) {
    const config = displayConfig(pack, source, options.now);
    if (!options.trustedDisplayConfigs.some((trusted) => same(trusted, config)))
      fail("policy_blocked");
  }
  return pack.displayText;
}
