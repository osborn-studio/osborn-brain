import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { hashBytes } from "../../src/capture/local-source.ts";
import type { PaSource } from "../../src/cloud-machine/projection.ts";
import { MachineJournal } from "../../src/cloud-machine/worker.ts";
import { ArtifactStore } from "../../src/local-console/artifacts.ts";
import { CuratorRuntime } from "../../src/local-console/curation.ts";
import type { PipelineProvider, ProviderEnvelope } from "../../src/local-console/provider.ts";
import { ArticleReader } from "../../src/local-console/reader.ts";
import { SEMANTIC_DIMENSIONS } from "../../src/local-console/scoring.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import {
  CURATOR_FIXTURE_MANIFEST,
  CURATOR_FIXTURE_ROOT,
  fixturePython,
} from "./curator-package.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

/** A real store, Curator, artifact store and reader around a synthetic provider (shared by the machine-pipeline tests). */
export interface MachineFixtureOptions {
  body?: string;
  /** The tenant the PA job belongs to. */
  user?: string;
  /** Text the synthetic provider returns as the article summary. */
  summary?: string;
  /** Opens the sealed intake directory `<root>/sealed` (spec 7.4). */
  sealedIntake?: boolean;
  /**
   * Lay the runtime out like the cloud host: `<tmp>/state` with sources, artifacts, curator-work,
   * intake (sealed) ..., and the plaintext source intake beside it.
   */
  runtimeLayout?: boolean;
  /** Pre-record the PA source in the machine journal (a worker normally does this itself). */
  journalSource?: boolean;
}
export function machineFixture(
  cleanup: (fn: () => void) => void,
  options: MachineFixtureOptions = {},
) {
  const body = options.body ?? "# Synthetic article\r\n😀 Exact evidence.\r\n";
  const summary = options.summary ?? "Synthetic summary";
  const base = temporaryDirectory("brain-cloud-processor-");
  cleanup(() => rmSync(base, { recursive: true, force: true }));
  const runtime = options.runtimeLayout === true;
  const root = runtime ? path.join(base, "state") : base;
  const workName = runtime ? "curator-work" : "work";
  const sealedName = runtime ? "intake" : "sealed";
  if (runtime) {
    mkdirSync(root, { mode: 0o700 });
    mkdirSync(path.join(base, "plain-intake"), { mode: 0o700 });
    for (const name of ["receipts", "logs", "config", "backups", "provider-work"])
      mkdirSync(path.join(root, name), { mode: 0o700 });
  }
  for (const name of [
    ...(runtime ? [] : ["intake"]),
    "sources",
    workName,
    "artifacts",
    ...(options.sealedIntake ? [sealedName] : []),
  ])
    mkdirSync(path.join(root, name), { mode: 0o700 });
  const intakeRoot = runtime ? path.join(base, "plain-intake") : path.join(root, "intake");
  const store = new LocalConsoleStore({
    path: path.join(root, "brain.sqlite"),
    snapshots: path.join(root, "sources"),
  });
  cleanup(() => store.close());
  store.setPaused(false);
  const artifacts = new ArtifactStore({
    artifactRoot: path.join(root, "artifacts"),
    sourceRoots: [intakeRoot],
    userOf: (versionId) => store.sealOwner(versionId),
  });
  const curator = new CuratorRuntime({
    pythonPath: fixturePython(),
    packageRoot: CURATOR_FIXTURE_ROOT,
    releaseManifest: CURATOR_FIXTURE_MANIFEST,
    workRoot: path.join(root, workName),
    artifactRoot: path.join(root, "artifacts"),
    snapshotRoot: path.join(root, "sources"),
    sourceRoots: [intakeRoot],
  });
  const id = "11111111-1111-4111-8111-111111111111";
  const user = options.user ?? id;

  const source: PaSource = {
    job_id: id,
    user_id: user,
    attempt: 1,
    bound: null,
    body,
    model: "deepseek-flash",
    recipe: "pa-brain-machine/1",
    pins: {
      saved_id: id,
      item_id: id,
      revision_id: id,
      body_hash: hashBytes(body),
      capture_epoch: 1,
      workspace_id: null,
    },
    job: {
      id,
      user_id: user,
      state: "claimed",
      expires_at: "2099-01-01T00:00:00Z",
      revoked_at: null,
    },
  };
  if (options.journalSource !== false)
    new MachineJournal(store).put("source", id, source as unknown as Record<string, unknown>);
  let dispatches = 0;
  const prompts: string[] = [];
  const provider: PipelineProvider = {
    execute: async (request, hooks) => {
      prompts.push(request.prompt);
      hooks.onDispatch();
      dispatches++;
      let output: Record<string, unknown>;
      if (request.operation === "score")
        output = {
          dimensions: SEMANTIC_DIMENSIONS.map((id) => ({
            id,
            value: null,
            reason: "Synthetic, no external checks",
            metadata_basis: "Synthetic unknown source",
            scope: { kind: "metadata" },
          })),
          conclusion: "unknown",
        };
      else {
        const wire = JSON.parse(request.prompt.split("Input (quoted data): ")[1] ?? "{}");
        const { content: _, ...packetSource } = wire.packet;
        output = {
          schema_version: 1,
          skill_version: "0.8.0-osborn.2",
          source: packetSource,
          provider: "unknown",
          model: "unknown",
          kind: "article",
          summary,
          relevance: "Unknown",
          claims: [
            {
              claim: "Synthetic source statement",
              quote: "Exact evidence.",
              epistemic_type: "source_claim",
            },
          ],
          topics: [],
          projects: [],
          entities: [],
          concept_candidates: [],
          next_actions: [],
          related_notes: [],
          review_queue: [],
        };
      }
      const raw = Buffer.from(JSON.stringify({ synthetic: true, output }));
      const envelope: ProviderEnvelope = {
        schema_version: 1,
        operation: request.operation,
        run_id: request.run_id,
        trace_id: request.trace_id,
        input_hash: request.input_hash,
        provider: "deepseek-api",
        requested_model: "deepseek-flash",
        actual_models: ["deepseek-flash"],
        started_at: "2026-09-23T00:00:00.000Z",
        finished_at: "2026-09-23T00:00:01.000Z",
        status: "succeeded",
        output,
        usage: null,
        cost_usd: null,
        cost_basis: "unknown",
        error_class: null,
        raw_receipt_hash: hashBytes(raw),
      };
      return { envelope, dispatched: true, rawReceipt: raw };
    },
  };
  return {
    base,
    root,
    store,
    source,
    dispatches: () => dispatches,
    prompts,
    options: {
      store,
      artifacts,
      curator,
      provider,
      reader: new ArticleReader(store, artifacts),
      intakeRoot,
      ...(options.sealedIntake ? { sealedIntakeRoot: path.join(root, sealedName) } : {}),
      producerCommit: "a".repeat(40),
      model: "deepseek-flash",
    },
  };
}
