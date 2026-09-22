import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  boundedText,
  controlId,
  exactKeys,
  type LocalConsoleStore,
  type SourceSpanClaimReference,
} from "../local-console/store.ts";
import type {
  BridgeCandidate,
  BridgeConsolePort,
  BridgeRevision,
  BridgeStatus,
} from "./console.ts";
import {
  authorize,
  canonicalize,
  digest,
  fail,
  type Scope,
  type SourceRecord,
  type SourceRef,
  sha256,
  type TrustedConfig,
  type VerifiedSourcePack,
  validate,
  verifySourcePackDirectory,
} from "./contracts.ts";
import { createResultPack, type ResultPackInput } from "./result-pack.ts";
import type { ExposureCheck, ShadowStore } from "./shadow.ts";

export interface SourceMapping {
  mapping_id: string;
  source_ref: SourceRef;
  source_record: SourceRecord;
  canonical_id: string;
  version_id: string;
  received_at: string;
  origin_pack_id: string;
}
export interface ImportReceipt {
  consumer: "brain-local";
  input_pack_or_event_id: string;
  input_sha256: string;
  received_at: string;
  status: "accepted" | "duplicate" | "rejected" | "blocked";
  consumer_record_refs: string[];
  error_code?: string;
}
export interface BridgeOptions {
  store: LocalConsoleStore;
  importsRoot: string;
  scope: Scope;
  actorBinding: { external_actor: string; local_actor: string };
  trustedConfigs: TrustedConfig[];
  shadow: ShadowStore;
  materialMode: "fixture" | "baseline";
  now?: () => number;
}
export interface Candidate extends BridgeCandidate {
  mapping_ids: string[];
  evaluation_period_id: string;
  generation_method: string;
  prompt_sha256: string;
  previous_text: string | null;
  input_sha256: string;
  idempotency_key: string;
  created_at: string;
}
export class BrainBridge implements BridgeConsolePort {
  constructor(readonly options: BridgeOptions) {
    validate("Scope", options.scope);
    if (
      options.actorBinding.external_actor !== options.scope.user_id ||
      options.actorBinding.local_actor !== "owner"
    )
      fail("actor_binding_required");
    options.store.bridgeTransaction(() => {
      const binding = options.store.bridgeRecords("binding")[0];
      const input = { scope: options.scope, actor: options.actorBinding };
      if (binding && canonicalize(binding) !== canonicalize(input)) fail("actor_binding_required");
      if (!binding) options.store.appendBridgeRecord("binding", "owner", input);
      const material = options.store.bridgeRecords("material_binding")[0];
      if (material && material.mode !== options.materialMode) fail("material_mode_conflict");
      if (!material)
        options.store.appendBridgeRecord("material_binding", "mode", {
          mode: options.materialMode,
        });
    });
    if (!path.isAbsolute(options.importsRoot)) fail("unsafe_path");
    mkdirSync(options.importsRoot, { recursive: true, mode: 0o700 });
    if (lstatSync(options.importsRoot).isSymbolicLink()) fail("unsafe_path");
  }
  now() {
    return new Date((this.options.now ?? Date.now)());
  }
  records<T>(kind: string): T[] {
    return this.options.store.bridgeRecords(kind) as T[];
  }
  mappings(): SourceMapping[] {
    return this.records<SourceMapping>("mapping").filter(
      (row) => canonicalize(row.source_ref.owner_scope) === canonicalize(this.options.scope),
    );
  }
  mapping(id: string): SourceMapping {
    const row = this.mappings().find((row) => row.mapping_id === id);
    if (!row) fail("source_unavailable");
    return row;
  }
  assertControls(ref: SourceRef) {
    if (
      this.records<{ owner_scope: Scope; denied: boolean }>("scope_guard").some(
        (row) => row.denied && canonicalize(row.owner_scope) === canonicalize(ref.owner_scope),
      )
    )
      fail("policy_blocked");
    if (
      this.records<{ source_ref: SourceRef }>("source_control").some(
        (row) =>
          row.source_ref &&
          canonicalize(row.source_ref.owner_scope) === canonicalize(ref.owner_scope) &&
          row.source_ref.source_id === ref.source_id,
      )
    )
      fail("policy_blocked");
  }
  config(
    record: SourceRecord,
    purpose = "local_brain_processing" as TrustedConfig["grant"]["purpose"],
    recipient = "brain-local",
  ): TrustedConfig {
    this.assertControls(record.source_ref);
    const config = this.options.trustedConfigs.find((row) => {
      try {
        authorize({
          ...row,
          source: record.source_version,
          scope: this.options.scope,
          purpose,
          recipient,
          now: this.now(),
        });
        return true;
      } catch {
        return false;
      }
    });
    if (!config) fail("policy_blocked");
    return config;
  }
  async importPack(root: string): Promise<ImportReceipt> {
    try {
      return await this.#importPack(root);
    } catch (error) {
      const code =
        (error as { code?: string }).code ?? (error instanceof Error ? error.message : "");
      const receipt: ImportReceipt = {
        consumer: "brain-local",
        input_pack_or_event_id: crypto.randomUUID(),
        input_sha256: digest({ selected_directory: root }),
        received_at: this.now().toISOString(),
        status: /policy|scope|actor|denied|withdrawn|blocked/.test(code) ? "blocked" : "rejected",
        consumer_record_refs: [],
        error_code: /^[a-z_]{1,80}$/.test(code) ? code : "import_failed",
      };
      this.options.store.appendBridgeRecord("import_rejection", receipt.input_pack_or_event_id, {
        ...receipt,
        digest_basis: "selected_directory_request_not_payload",
      });
      return receipt;
    }
  }
  async #importPack(root: string): Promise<ImportReceipt> {
    let pack: VerifiedSourcePack | undefined;
    for (const trustedConfig of this.options.trustedConfigs) {
      try {
        pack = await verifySourcePackDirectory(root, {
          trustedConfig,
          scope: this.options.scope,
          purpose: "local_brain_processing",
          recipient: "brain-local",
          now: this.now(),
        });
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== "policy_blocked") throw error;
      }
    }
    if (!pack?.raw_bytes || !pack.record.source_version.normalized_text_sha256)
      fail("content_unavailable");
    const config = this.config(pack.record);
    const sourceRef = pack.record.source_ref;
    const mappingId = `map_${digest([sourceRef.owner_system, sourceRef.owner_scope, sourceRef.source_id, sourceRef.version_id])}`;
    const receivedAt = this.now().toISOString();
    const verified = pack;
    const replay = (): ImportReceipt | null => {
      const oldReceipt = this.records<ImportReceipt>("import_receipt").find(
        (row) => row.input_pack_or_event_id === verified.manifest.pack_id,
      );
      if (oldReceipt && oldReceipt.input_sha256 !== verified.payload_digest)
        fail("idempotency_conflict");
      const prior = this.mappings().find((row) => row.mapping_id === mappingId);
      if (!prior) return null;
      if (
        canonicalize(prior.source_ref) !== canonicalize(sourceRef) ||
        canonicalize(prior.source_record.source_version) !==
          canonicalize(verified.record.source_version)
      )
        fail("source_identity_conflict");
      this.options.store.assertSourceAccess(prior.version_id);
      const receipt: ImportReceipt = {
        consumer: "brain-local",
        input_pack_or_event_id: verified.manifest.pack_id,
        input_sha256: verified.payload_digest,
        received_at: receivedAt,
        status: "duplicate",
        consumer_record_refs: [prior.mapping_id],
      };
      if (!oldReceipt)
        this.options.store.appendBridgeRecord("import_receipt", verified.manifest.pack_id, receipt);
      return receipt;
    };
    const prior = this.options.store.bridgeTransaction(replay);
    if (prior) return prior;
    const directory = path.join(this.options.importsRoot, mappingId);
    if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
    if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink())
      fail("unsafe_path");
    const locator = path.join(directory, "raw.txt");
    if (existsSync(locator)) {
      if (
        !lstatSync(locator).isFile() ||
        lstatSync(locator).isSymbolicLink() ||
        lstatSync(locator).nlink !== 1 ||
        !readFileSync(locator).equals(pack.raw_bytes)
      )
        fail("source_identity_conflict");
    } else writeFileSync(locator, pack.raw_bytes, { flag: "wx", mode: 0o600 });
    const ids = await this.options.store.ingest({
      locator,
      allowlist: [this.options.importsRoot],
      // LocalConsoleStore deduplicates (canonical, raw hash). Include PA version so
      // identical bytes in two authoritative versions never share access or spans.
      sourceKey: `pa:${digest([sourceRef.owner_system, sourceRef.owner_scope, sourceRef.source_id, sourceRef.version_id])}`,
    });
    const receipt: ImportReceipt = {
      consumer: "brain-local",
      input_pack_or_event_id: pack.manifest.pack_id,
      input_sha256: pack.payload_digest,
      received_at: receivedAt,
      status: "accepted",
      consumer_record_refs: [mappingId],
    };
    return this.options.store.bridgeTransaction(() => {
      this.assertControls(sourceRef);
      this.config(pack.record);
      const duplicate = replay();
      if (duplicate) return duplicate;
      const mapping: SourceMapping = {
        mapping_id: mappingId,
        source_ref: sourceRef,
        source_record: pack.record,
        canonical_id: ids.canonical_id,
        version_id: ids.version_id,
        received_at: receivedAt,
        origin_pack_id: pack.manifest.pack_id,
      };
      this.options.store.appendBridgeRecord("mapping", mappingId, mapping);
      this.options.store.appendBridgeRecord("source_access", ids.version_id, {
        version_id: ids.version_id,
        allowed: true,
        valid_until: [config.rights.valid_until, config.grant.valid_until]
          .filter((v): v is string => v !== null)
          .sort((a, b) => Date.parse(a) - Date.parse(b))[0],
      });
      this.options.store.appendBridgeRecord("import_receipt", pack.manifest.pack_id, receipt);
      return receipt;
    });
  }
  source(mappingId: string) {
    const mapping = this.mapping(mappingId);
    this.config(mapping.source_record);
    const bytes = this.options.store.readSource(mapping.version_id);
    if (!bytes || sha256(bytes) !== mapping.source_ref.raw_sha256) fail("source_unavailable");
    const text = bytes.toString("utf8").replace(/\r\n?/g, "\n");
    if (sha256(text) !== mapping.source_record.source_version.normalized_text_sha256)
      fail("source_unavailable");
    return { source_ref: mapping.source_ref, text, normalized_text_sha256: sha256(text) };
  }
  status(): BridgeStatus {
    const sources = this.mappings().map((mapping) => {
      try {
        this.source(mapping.mapping_id);
        return {
          mapping_id: mapping.mapping_id,
          source_id: mapping.source_ref.source_id,
          version_id: mapping.source_ref.version_id,
          visible: true,
          reason: "原文已核验；不代表主张已核实",
        };
      } catch {
        return {
          mapping_id: mapping.mapping_id,
          source_id: mapping.source_ref.source_id,
          version_id: mapping.source_ref.version_id,
          visible: false,
          reason: "已撤回、过期或来源不可用",
        };
      }
    });
    const candidates = this.records<Candidate>("candidate").flatMap((row) => {
      try {
        return [this.candidate(row.candidate_id)];
      } catch {
        return [];
      }
    });
    const revisions = this.records<AcceptedRevision>("acceptance").flatMap((row) => {
      try {
        this.candidate(row.candidate_id);
        const revision = this.options.store.readWikiRevision(row.revision_id);
        const claim_refs = revision.claim_references.flatMap((claim, index) => {
          if (!("kind" in claim)) return [];
          const mapping = this.mappings().find((source) => source.version_id === claim.version_id);
          return mapping
            ? [
                {
                  claim_id: `claim_${digest([row.revision_id, index, claim])}`,
                  mapping_id: mapping.mapping_id,
                  quote: claim.quote,
                  start: claim.start,
                  end: claim.end,
                },
              ]
            : [];
        });
        return [{ ...row, claim_refs }];
      } catch {
        return [];
      }
    });
    return {
      sources,
      candidates,
      revisions,
      external_feedback_count: this.records("external_feedback").length,
      behavior_count: this.records("external_behavior").length,
    };
  }
  propose(input: Parameters<BridgeConsolePort["propose"]>[0]): Candidate {
    exactKeys(input, [
      "idempotency_key",
      "question",
      "mapping_ids",
      "previous_revision_id",
      "evaluation_period_id",
    ]);
    controlId(input.idempotency_key);
    boundedText(input.question);
    controlId(input.evaluation_period_id);
    if (
      !Array.isArray(input.mapping_ids) ||
      !input.mapping_ids.length ||
      input.mapping_ids.length > 5 ||
      new Set(input.mapping_ids).size !== input.mapping_ids.length
    )
      fail("invalid_input");
    const sources = input.mapping_ids.map((id) => ({ id, ...this.source(id) }));
    const requestHash = digest(input);
    const old = this.records<Candidate>("candidate").find(
      (row) => row.idempotency_key === input.idempotency_key,
    );
    if (old) {
      if (old.input_sha256 !== requestHash) fail("idempotency_conflict");
      return this.candidate(old.candidate_id);
    }
    const previous = input.previous_revision_id
      ? this.options.store.readWikiRevision(input.previous_revision_id)
      : null;
    if (previous && previous.question !== input.question) fail("revision_conflict");
    if (previous) {
      for (const version of previous.source_version_ids) {
        const inherited = this.mappings().filter((row) => row.version_id === version);
        if (!inherited.length) fail("policy_blocked");
        for (const mapping of inherited) this.source(mapping.mapping_id);
      }
    }
    const claims: Candidate["claim_refs"] = [];
    for (const source of sources) {
      let characterOffset = 0;
      for (const line of source.text.split("\n")) {
        const start = Buffer.byteLength(source.text.slice(0, characterOffset));
        characterOffset += line.length + 1;
        if (!line.trim()) continue;
        const quote = Array.from(line).slice(0, 512).join("");
        claims.push({
          claim_id: `claim_${digest([source.source_ref, start, quote])}`,
          mapping_id: source.id,
          quote,
          start,
          end: start + Buffer.byteLength(quote),
        });
        if (claims.filter((row) => row.mapping_id === source.id).length === 3) break;
      }
    }
    if (!claims.length) fail("source_unavailable");
    const addition = `## 来源摘录候选\n\n${claims.map((claim, index) => `[Source-derived] ${claim.quote}\n\n引用 ${index + 1}：${claim.claim_id}`).join("\n\n")}\n\n[My inference] 尚未形成跨来源推论。\n\n[Decision candidate] 核对引用及适用条件后，再决定工程或投研行动。`;
    const text = previous ? `${previous.text}\n\n${addition}` : addition;
    boundedText(text, 65536);
    const requestBytes = Buffer.from(
      canonicalize({
        method: "offline-quoted-extract/1.0",
        question: input.question,
        sources,
        parent_sha256: previous?.content_hash ?? null,
      }),
    );
    if (requestBytes.length > 1024 * 1024) fail("invalid_input");
    const row: Candidate = {
      candidate_id: `cand_${crypto.randomUUID()}`,
      question: input.question,
      text,
      content_sha256: sha256(text),
      previous_revision_id: input.previous_revision_id,
      previous_content_sha256: previous?.content_hash ?? null,
      previous_text: previous?.text ?? null,
      claim_refs: claims,
      review_status: "pending",
      validity: "current",
      mapping_ids: [...input.mapping_ids],
      evaluation_period_id: input.evaluation_period_id,
      generation_method: "offline-quoted-extract/1.0",
      prompt_sha256: sha256(requestBytes),
      input_sha256: requestHash,
      idempotency_key: input.idempotency_key,
      created_at: this.now().toISOString(),
    };
    return this.options.store.bridgeTransaction(() => {
      this.options.store.appendBridgeRecord("generation_request", row.candidate_id, {
        candidate_id: row.candidate_id,
        request_sha256: row.prompt_sha256,
        request_base64: requestBytes.toString("base64"),
        external_processing: "deny",
        cost_micros: 0,
      });
      this.options.store.appendBridgeRecord("candidate", row.candidate_id, row);
      return row;
    });
  }
  accept(input: Parameters<BridgeConsolePort["accept"]>[0]): BridgeRevision {
    exactKeys(input, [
      "idempotency_key",
      "candidate_id",
      "expected_content_sha256",
      "previous_revision_id",
      "change_reason",
    ]);
    controlId(input.idempotency_key);
    boundedText(input.change_reason);
    const candidate = this.candidate(input.candidate_id);
    if (
      candidate.content_sha256 !== input.expected_content_sha256 ||
      candidate.previous_revision_id !== input.previous_revision_id
    )
      fail("revision_conflict");
    const requestHash = digest(input);
    const old = this.records<AcceptedRevision>("acceptance").find(
      (row) => row.idempotency_key === input.idempotency_key,
    );
    if (old) {
      if (old.input_sha256 !== requestHash) fail("idempotency_conflict");
      return old;
    }
    const quarantined = this.options.shadow.readQuarantinedAcceptance(input.idempotency_key);
    if (quarantined) {
      if (quarantined.input_sha256 !== requestHash) fail("idempotency_conflict");
      return quarantined.public_result as unknown as BridgeRevision;
    }
    const parent = candidate.previous_revision_id
      ? this.options.store.readWikiRevision(candidate.previous_revision_id)
      : null;
    const mappings = [
      ...new Map(
        [
          ...candidate.mapping_ids.map((id) => this.mapping(id)),
          ...this.mappings().filter((mapping) =>
            parent?.source_version_ids.includes(mapping.version_id),
          ),
        ].map((mapping) => [mapping.mapping_id, mapping]),
      ).values(),
    ];
    for (const mapping of mappings) this.source(mapping.mapping_id);
    const refs = mappings.map((row) => row.source_ref);
    return this.options.shadow.withExposureCheck(
      this.options.actorBinding.external_actor,
      this.options.scope,
      candidate.evaluation_period_id,
      refs,
      (exposure: ExposureCheck) => {
        if (exposure.exposure_status !== "independent") {
          const result: BridgeRevision = {
            revision_id: `quarantine_${crypto.randomUUID()}`,
            question: candidate.question,
            text: "",
            content_sha256: candidate.content_sha256,
            evaluation_mode: "shadow",
            exposure_status: exposure.exposure_status,
            review_status: "accepted",
            validity: "unknown",
          };
          this.options.shadow.saveQuarantinedAcceptance({
            acceptance_id: result.revision_id,
            idempotency_key: input.idempotency_key,
            input_sha256: requestHash,
            public_result: result,
            candidate,
            exposure,
            actor_ref: this.options.actorBinding.external_actor,
            owner_scope: this.options.scope,
            change_reason: input.change_reason,
            accepted_at: this.now().toISOString(),
          });
          return result;
        }
        try {
          return this.options.store.bridgeTransaction(() => {
            for (const id of candidate.mapping_ids) this.source(id);
            const previous = candidate.previous_revision_id
              ? this.options.store.readWikiRevision(candidate.previous_revision_id)
              : null;
            if ((previous?.content_hash ?? null) !== candidate.previous_content_sha256)
              fail("revision_conflict");
            const claims: SourceSpanClaimReference[] = candidate.claim_refs.map((claim) => ({
              kind: "source_span",
              version_id: this.mapping(claim.mapping_id).version_id,
              normalized_text_sha256: this.source(claim.mapping_id).normalized_text_sha256,
              start: claim.start,
              end: claim.end,
              quote: claim.quote,
            }));
            const revision = this.options.store.saveWikiRevision(
              {
                idempotency_key: `bridge_${input.idempotency_key}`,
                question: candidate.question,
                text: candidate.text,
                source_version_ids: [
                  ...new Set([
                    ...(previous?.source_version_ids ?? []),
                    ...mappings.map((row) => row.version_id),
                  ]),
                ],
                claim_references: [
                  ...new Map(
                    [...(previous?.claim_references ?? []), ...claims].map((claim) => [
                      canonicalize(claim),
                      claim,
                    ]),
                  ).values(),
                ],
                previous_revision_id: candidate.previous_revision_id,
                change_reason: input.change_reason,
                dispute_scope: "人工确认引用摘录；外部事实与跨源推论尚未核实",
              },
              { paBridgeAccepted: true },
            );
            const result: AcceptedRevision = {
              revision_id: revision.revision_id,
              candidate_id: candidate.candidate_id,
              question: revision.question,
              text: revision.text,
              content_sha256: revision.content_hash,
              evaluation_mode: this.options.materialMode,
              exposure_status: exposure.exposure_status,
              exposure_refs: exposure.exposure_refs,
              evaluation_period_id: candidate.evaluation_period_id,
              review_status: "accepted",
              validity: "current",
              source_refs: refs,
              previous_revision_id: revision.previous_revision_id,
              idempotency_key: input.idempotency_key,
              input_sha256: requestHash,
              reviewed_by: this.options.actorBinding.external_actor,
              generated_at: this.now().toISOString(),
            };
            this.options.store.appendBridgeRecord("acceptance", revision.revision_id, result);
            return result;
          });
        } catch (error) {
          if (error instanceof Error && error.message === "revision_conflict")
            this.options.store.appendBridgeRecord("conflict", candidate.candidate_id, {
              candidate_id: candidate.candidate_id,
              reason: "manual_baseline_changed",
              received_at: this.now().toISOString(),
            });
          throw error;
        }
      },
    );
  }
  candidate(id: string): Candidate {
    const row = this.records<Candidate>("candidate").find((row) => row.candidate_id === id);
    if (!row) fail("candidate_unavailable");
    for (const mappingId of row.mapping_ids) this.source(mappingId);
    if (row.previous_revision_id) {
      const parent = this.options.store.readWikiRevision(row.previous_revision_id);
      for (const version of parent.source_version_ids) {
        const inherited = this.mappings().filter((mapping) => mapping.version_id === version);
        if (!inherited.length) fail("policy_blocked");
        for (const mapping of inherited) this.source(mapping.mapping_id);
      }
    }
    if (sha256(row.text) !== row.content_sha256) fail("candidate_unavailable");
    return {
      ...row,
      review_status: this.records<AcceptedRevision>("acceptance").some(
        (acceptance) => acceptance.candidate_id === id,
      )
        ? "accepted"
        : row.review_status,
    };
  }
  /** Frozen mainline audit projection. No shadow reads, scores or timing fields. */
  mainlineDigest(): string {
    const candidates = this.records<Candidate>("candidate").map((row, index) => ({
      candidate_id: row.candidate_id,
      rank: index + 1,
      selected: this.records<AcceptedRevision>("acceptance").some(
        (accepted) => accepted.candidate_id === row.candidate_id,
      ),
      disposition: this.records<AcceptedRevision>("acceptance").some(
        (accepted) => accepted.candidate_id === row.candidate_id,
      )
        ? "accepted"
        : row.review_status,
      reason: row.generation_method,
      content_sha256: row.content_sha256,
      prompt_sha256: row.prompt_sha256,
    }));
    return digest({
      candidates,
      wiki: this.options.store
        .listWikiRevisions()
        .map((row) => ({ revision_id: row.revision_id, content_sha256: row.content_hash })),
    });
  }
  async exportResult(revisionId: string, destination: string, producerCommit: string) {
    if (!path.isAbsolute(destination) || existsSync(destination)) fail("unsafe_path");
    const accepted = this.records<AcceptedRevision>("acceptance").find(
      (row) => row.revision_id === revisionId,
    );
    if (!accepted) fail("candidate_unavailable");
    const candidate = this.candidate(accepted.candidate_id);
    const revision = this.options.store.readWikiRevision(revisionId);
    const mappings = accepted.source_refs.map((ref) => {
      const mapping = this.mappings().find(
        (row) => canonicalize(row.source_ref) === canonicalize(ref),
      );
      if (!mapping) fail("source_unavailable");
      this.source(mapping.mapping_id);
      return mapping;
    });
    // Receiving a processing grant never silently creates a PA display grant.
    const displayConfigs = mappings.map((mapping) => {
      try {
        return this.config(mapping.source_record, "pa_reader_display", "pa-reader");
      } catch {
        return null;
      }
    });
    const displayAllowed = displayConfigs.every((config) => config !== null);
    const configs = mappings.map((mapping, index) =>
      displayAllowed
        ? (displayConfigs[index] as TrustedConfig)
        : this.config(mapping.source_record),
    );
    const input: ResultPackInput = {
      result: {
        schema_version: "1.0",
        result_id: crypto.randomUUID(),
        source_refs: accepted.source_refs,
        owner_scope: this.options.scope,
        revision_id: revisionId.replace(/^wiki_/, ""),
        previous_revision_id: revision.previous_revision_id?.replace(/^wiki_/, "") ?? null,
        content_sha256: revision.content_hash,
        result_kind: "wiki_revision",
        baseline_method_version: candidate.generation_method,
        reviewed_by: accepted.reviewed_by,
        review_status: "accepted",
        generated_at: accepted.generated_at,
        validity: "current",
        display_payload_ref: displayAllowed ? "display.txt" : null,
        reference_manifest_ref: "references.json",
        rights_policy_ref: configs[0]?.rights.policy_id ?? "",
        evaluation_mode: accepted.evaluation_mode,
        exposure_status: "independent",
        exposure_refs: [],
        evaluation_period_id: accepted.evaluation_period_id,
      },
      displayText: displayAllowed ? revision.text : null,
      references: {
        schema_name: "brain-reference-manifest",
        schema_version: "1.0",
        sources: mappings.map((mapping, index) => ({
          source_ref: mapping.source_ref,
          rights_policy_ref: configs[index]?.rights.policy_id ?? "",
          rights_policy_version: configs[index]?.rights.version ?? "",
          grant_id: configs[index]?.grant.grant_id ?? "",
        })),
        claims: revision.claim_references.map((claim, index) => {
          if (!("kind" in claim)) fail("policy_blocked");
          const mapping = mappings.find((row) => row.version_id === claim.version_id);
          if (!mapping) fail("source_unavailable");
          this.options.store.validateSourceSpan(claim);
          return {
            claim_id: `claim_${digest([revisionId, index, claim])}`,
            text: displayAllowed ? claim.quote : null,
            source_ref: mapping.source_ref,
            span: {
              normalized_text_sha256: claim.normalized_text_sha256,
              unit: "utf8_bytes",
              start: claim.start,
              end: claim.end,
            },
            quote: displayAllowed ? claim.quote : null,
          };
        }),
      },
      researchCandidates: [],
      rights: [
        ...new Map(configs.map((config) => [digest(config.rights), config.rights])).values(),
      ],
      grants: [...new Map(configs.map((config) => [digest(config.grant), config.grant])).values()],
      producerCommit,
      createdAt: this.now().toISOString(),
      sourceCutoffAt: candidate.created_at,
      exportPolicyRef: configs[0]?.grant.grant_id ?? "",
      historyCompleteness: "partial",
    };
    const staged = `${destination}.pending-${crypto.randomUUID()}`;
    const pack = await createResultPack(staged, input);
    return this.options.shadow.withExposureCheck(
      this.options.actorBinding.external_actor,
      this.options.scope,
      accepted.evaluation_period_id,
      accepted.source_refs,
      (check) => {
        if (check.exposure_status !== "independent") fail("shadow_exposure_blocks_baseline");
        let published = false;
        try {
          return this.options.store.bridgeTransaction(() => {
            for (const mapping of mappings) {
              this.source(mapping.mapping_id);
              if (displayAllowed)
                this.config(mapping.source_record, "pa_reader_display", "pa-reader");
            }
            if (existsSync(destination)) fail("unsafe_path");
            renameSync(staged, destination);
            published = true;
            const receipt: ImportReceipt = {
              consumer: "brain-local",
              input_pack_or_event_id: pack.manifest.pack_id,
              input_sha256: pack.manifest.payload_digest,
              received_at: this.now().toISOString(),
              status: "accepted",
              consumer_record_refs: [revisionId],
            };
            this.options.store.appendBridgeRecord("result_receipt", pack.manifest.pack_id, receipt);
            return { pack, receipt };
          });
        } catch (error) {
          if (published && !existsSync(staged)) renameSync(destination, staged);
          throw error;
        }
      },
    );
  }
}

export interface AcceptedRevision extends BridgeRevision {
  evaluation_mode: BridgeOptions["materialMode"];
  candidate_id: string;
  source_refs: SourceRef[];
  evaluation_period_id: string;
  exposure_refs: string[];
  previous_revision_id: string | null;
  idempotency_key: string;
  input_sha256: string;
  reviewed_by: string;
  generated_at: string;
}
