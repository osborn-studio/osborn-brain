import semanticSchema from "../../config/local-semantic-score.schema.json" with { type: "json" };
import { type ArtifactStore, buildArtifact } from "./artifacts.ts";
import { sourceEvidence, stableJson } from "./curation.ts";
import { validateProviderEnvelope } from "./provider.ts";
import { analyzeArticle, validateSemanticScore } from "./scoring.ts";
import { articleBody, SOURCE_QUALITY_PROMPT_VERSION } from "./source-quality.ts";
import type { LocalConsoleStore } from "./store.ts";

/** Plain text data only. UI consumers must use textContent, never innerHTML/Markdown HTML. */
export class ArticleReader {
  constructor(
    readonly store: LocalConsoleStore,
    readonly artifacts: ArtifactStore,
  ) {}

  read(id: string) {
    const registered = this.store.resolveArtifact(id);
    const artifact = this.artifacts.read(registered.artifact_id);
    const job = registered.job;
    if (artifact.canonical_id !== job.canonical_id || artifact.version_id !== job.version_id)
      throw new Error("artifact_unavailable");
    const source = this.store.snapshot(job.version_id);
    const rebuilt = buildArtifact({
      canonical_id: job.canonical_id,
      version_id: job.version_id,
      snapshotRoot: source.snapshotRoot,
      snapshot: source.snapshot,
      providerEnvelope: artifact.provider_envelope,
      processing_coverage: artifact.processing_coverage,
    });
    if (stableJson(rebuilt) !== stableJson(artifact)) throw new Error("artifact_unavailable");
    const jobs = this.store
      .jobs(job.version_id)
      .filter((candidate) => candidate.processing_revision === job.processing_revision);
    const result = (stage: string) => {
      const candidate = jobs.find((candidate) => candidate.stage === stage);
      const output = candidate && this.store.readResult(candidate.job_id);
      if (!output) throw new Error("artifact_unavailable");
      return JSON.parse(output) as unknown;
    };
    if (
      stableJson(result("curate")) !== stableJson(artifact.provider_envelope) ||
      stableJson(result("validate_quotes")) !== stableJson(artifact.quote_mappings)
    )
      throw new Error("artifact_unavailable");
    const text = source.bytes.toString("utf8");
    const evidence = sourceEvidence(source.bytes, source.snapshot.source_key);
    const body =
      job.prompt_version === SOURCE_QUALITY_PROMPT_VERSION
        ? articleBody(evidence.text)
        : evidence.text;
    const rule = analyzeArticle(evidence.title, body);
    if (stableJson(result("rule_score")) !== stableJson(rule))
      throw new Error("artifact_unavailable");
    const semantic = validateProviderEnvelope(result("semantic_score"), semanticSchema);
    const resolvedSemantic = validateSemanticScore(semantic.output, {
      source_text: body,
      question: "",
      version_id: job.version_id,
      skill_version: job.skill_version,
      prompt_version: job.prompt_version,
      source_completeness: source.snapshot.source_completeness,
    });
    if (semantic.status !== "succeeded" || semantic.operation !== "score" || !resolvedSemantic.ok)
      throw new Error("artifact_unavailable");
    const curator = artifact.curator_result;
    return {
      content_type: "text/plain" as const,
      canonical_id: artifact.canonical_id,
      version_id: artifact.version_id,
      artifact_id: artifact.artifact_id,
      source_text: text,
      summary: curator.summary,
      relevance: curator.relevance,
      claims: curator.claims.map((claim, index) => {
        const locator = artifact.quote_mappings[index];
        if (!locator) throw new Error("artifact_unavailable");
        return { ...claim, locator };
      }),
      topics: curator.topics,
      projects: curator.projects,
      entities: curator.entities,
      concept_candidates: curator.concept_candidates,
      next_actions: curator.next_actions,
      related_notes: curator.related_notes,
      review_queue: curator.review_queue,
      source_completeness: artifact.source_completeness,
      processing_coverage: artifact.processing_coverage,
      semantic_support: artifact.semantic_support,
      limitations: artifact.limitations,
      character_offset_unit: artifact.character_offset_unit,
      rule_score: rule,
      semantic_score: resolvedSemantic.output,
      provenance: {
        quotation_method: artifact.quote_resolution?.algorithm ?? "literal-quotes",
        provider: artifact.provider_envelope.provider,
        requested_model: artifact.provider_envelope.requested_model,
        actual_models: artifact.provider_envelope.actual_models,
        skill: artifact.package,
        curator_source: artifact.curator_source,
        prompt_version: job.prompt_version,
        processing_revision: job.processing_revision,
        scoring: {
          provider: semantic.provider,
          requested_model: semantic.requested_model,
          actual_models: semantic.actual_models,
        },
      },
    };
  }
}
