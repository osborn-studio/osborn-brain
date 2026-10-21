import { unlinkSync } from "node:fs";
import path from "node:path";
import type { ArtifactStore } from "../local-console/artifacts.ts";
import { type CuratorRuntime, createOnly } from "../local-console/curation.ts";
import { privateDirectory } from "../local-console/instance-lock.ts";
import { ArticlePipeline } from "../local-console/pipeline.ts";
import type { PipelineProvider, ProviderEnvelope } from "../local-console/provider.ts";
import type { ArticleReader } from "../local-console/reader.ts";
import type { LocalConsoleStore } from "../local-console/store.ts";
import type { MachineBudget } from "./budget.ts";
import { type PaSource, projectMachineAnalysis } from "./projection.ts";
import type { MachineProcessorContext } from "./worker.ts";

export function machineProcessor(options: {
  store: LocalConsoleStore;
  provider: PipelineProvider;
  curator: CuratorRuntime;
  artifacts: ArtifactStore;
  reader: ArticleReader;
  intakeRoot: string;
  producerCommit: string;
  model: string;
  /** Legacy single budget (tests and the pre-owners runtime). */
  budget?: MachineBudget;
  /** The tenant's own budget (spec 7.3). */
  budgets?: (user: string) => MachineBudget | undefined;
}) {
  return async (source: PaSource, context: MachineProcessorContext) => {
    if (source.model !== options.model) throw new Error("model_not_configured");
    const budget = options.budgets?.(source.user_id) ?? options.budget;
    const ref = { job_id: source.job_id, attempt: source.attempt };
    privateDirectory(options.intakeRoot);
    await context.checkGrant();
    const locator = path.join(options.intakeRoot, `${source.job_id}.md`);
    createOnly(locator, Buffer.from(source.body));
    const { version_id } = await options.store.ingest({
      locator,
      allowlist: [options.intakeRoot],
      sourceKey: `pa-machine:${source.job.user_id}:${source.pins.item_id}:${source.pins.revision_id}`,
      expectedRawSha256: source.pins.body_hash,
      maxBytes: 262144,
      sourceCompleteness: "unknown",
    });
    unlinkSync(locator); // Generated intake only; immutable verified snapshot remains in the backup domain.
    const access = (allowed: boolean) =>
      options.store.bridgeTransaction(() =>
        options.store.appendBridgeRecord("source_access", version_id, {
          version_id,
          allowed,
          valid_until: new Date(Date.now() + (allowed ? 300000 : 0)).toISOString(),
        }),
      );
    let boundaryFailure: unknown, publicationFailure: unknown;
    const gate = async () => {
      try {
        await context.checkGrant();
        access(true);
      } catch (error) {
        boundaryFailure = error;
        throw error;
      }
    };
    const revision = `pa_${source.job_id}`;
    const receipt = (stage: string): ProviderEnvelope => {
      const job = options.store
        .jobs(version_id)
        .find((j) => j.processing_revision === revision && j.stage === stage);
      const output = job && options.store.readResult(job.job_id);
      if (!output) throw new Error("provider_evidence_unavailable");
      return JSON.parse(output);
    };
    await gate();
    try {
      const pipeline = new ArticlePipeline({
        store: options.store,
        curator: options.curator,
        artifacts: options.artifacts,
        provider: {
          execute: async (request, hooks) => {
            await gate();
            // The original synchronous onDispatch fence is passed through unchanged.
            const result = await options.provider.execute(request, {
              onDispatch() {
                try {
                  context.assertLive();
                } catch (error) {
                  boundaryFailure = error;
                  throw error;
                }
                try {
                  options.store.bridgeTransaction(() => {
                    budget?.reserve(request, ref);
                    hooks.onDispatch();
                  });
                } catch (error) {
                  boundaryFailure = error;
                  throw error;
                }
              },
            });
            try {
              budget?.settle(request, result, ref);
            } catch {
              // The pre-dispatch reserve remains durable. Stop subsequent work;
              // never turn a failed accounting write into a free automatic retry.
              boundaryFailure = new Error("budget_ledger_unavailable");
              throw boundaryFailure;
            }
            await gate();
            return result;
          },
        },
        exporter: {
          export: async (artifact) => {
            await gate();
            const view = options.reader.read(artifact.artifact_id);
            const analysis = projectMachineAnalysis(
              source,
              view,
              {
                score: receipt("semantic_score"),
                curate: receipt("curate"),
              },
              options.producerCommit,
            );
            try {
              await context.publish(analysis);
            } catch (error) {
              publicationFailure = error;
              throw error;
            }
          },
        },
      });
      const jobs = await pipeline.run({
        version_id,
        revision,
        question: "评估这篇材料的阅读价值、八个维度与可核验的原文依据；保留不确定性。",
        policy: { sensitivity: "internal", provider_policy: "cloud_allowed" },
        redactionApplied: false,
        model: source.model,
      });
      if (publicationFailure) throw publicationFailure;
      if (boundaryFailure) throw boundaryFailure;
      if (jobs.length !== 7 || jobs.some((j) => j.state !== "succeeded")) {
        if (jobs.some((j) => ["auth_required", "quota_exceeded"].includes(j.error_class ?? "")))
          throw new Error("provider_unavailable");
        throw new Error(
          jobs.some((j) => j.state === "outcome_unknown")
            ? "model_outcome_unknown"
            : "processing_validation_failed",
        );
      }
    } finally {
      // PA remains the authenticated Reader. Local cached material is not a continuing grant.
      access(false);
    }
  };
}
