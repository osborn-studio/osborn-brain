#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalConsoleStore } from "../src/local-console/store.ts";
import {
  CONTRACT_DIGEST,
  canonicalize,
  digest,
  type FeedbackEnvelope,
  parseStrict,
  sha256,
  type TrustedConfig,
  verifySourcePackDirectory,
} from "../src/pa-bridge/contracts.ts";
import { FeedbackConsumer, VALUE_EVENT_TYPES } from "../src/pa-bridge/feedback.ts";
import {
  RESULT_CONTRACT_DIGEST,
  requireDailyBaseline,
  verifyResultPackDirectory,
} from "../src/pa-bridge/result-pack.ts";
import { BrainBridge, type Candidate } from "../src/pa-bridge/service.ts";
import { type ShadowInput, ShadowStore } from "../src/pa-bridge/shadow.ts";

const REPO = path.resolve(import.meta.dir, "..");
const FIXTURES = path.join(REPO, "tests/fixtures/pa-bridge/s1");
const SYNTHETIC_NOW = "2026-09-22T12:00:00.000Z";
const PERIOD = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const NOW = () => Date.parse(SYNTHETIC_NOW);
const SYNTHETIC_ACCEPTANCE =
  "Synthetic engineering conformance acceptance only; not owner reading, judgment, investment or actual user feedback.";
function assert(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code);
}
const json = async <T>(file: string): Promise<T> => parseStrict(await fs.readFile(file)) as T;
async function save(root: string, filename: string, value: unknown): Promise<void> {
  await fs.writeFile(path.join(root, filename), `${canonicalize(value)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
}
function blocked(operation: () => unknown, code: string): string {
  try {
    operation();
  } catch (error) {
    return error instanceof Error ? error.message : code;
  }
  throw new Error(code);
}

export function parseDemoArguments(args: string[]): { output: string; producerCommit: string } {
  assert(
    args.length === 4,
    "usage: --output ABSOLUTE_NEW_TMP_DIRECTORY --producer-commit CURRENT_GIT_SHA",
  );
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    assert(
      key && value && ["--output", "--producer-commit"].includes(key) && !Object.hasOwn(flags, key),
      "invalid_arguments",
    );
    flags[key] = value;
  }
  const output = flags["--output"];
  const producerCommit = flags["--producer-commit"];
  assert(
    output && path.isAbsolute(output) && producerCommit && /^[0-9a-f]{40}$/.test(producerCommit),
    "invalid_arguments",
  );
  return { output: path.resolve(output), producerCommit };
}

/** Entirely authored fixtures. Output is create-only and never targets an installed runtime or Vault. */
export async function runPaBrainS2Demo(options: { output: string; producerCommit: string }) {
  const startedAt = new Date().toISOString();
  const gitHead = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: REPO });
  assert(
    gitHead.exitCode === 0 && gitHead.stdout.toString().trim() === options.producerCommit,
    "producer_commit_must_be_current_head",
  );
  const gitStatus = Bun.spawnSync(["git", "status", "--porcelain=v1"], { cwd: REPO });
  assert(gitStatus.exitCode === 0, "git_status_unavailable");
  const sourceTreeDirty = gitStatus.stdout.length > 0;
  const parent = await fs.realpath(path.dirname(options.output));
  const temporaryRoots = [
    await fs.realpath(tmpdir()),
    await fs.realpath("/private/tmp").catch(() => "/tmp"),
  ];
  assert(
    temporaryRoots.some((root) => parent === root || parent.startsWith(`${root}${path.sep}`)),
    "output_must_be_under_tmp",
  );
  assert(parent === path.dirname(options.output), "output_parent_must_be_real_path");
  await fs.mkdir(options.output, { mode: 0o700 });
  const root = options.output;
  await save(root, "RUN-MARKER.json", {
    schema_name: "brain-s2-conformance-run",
    schema_version: "1.0",
    synthetic: true,
    started_at: startedAt,
    synthetic_event_clock: SYNTHETIC_NOW,
    source_commit: options.producerCommit,
    source_tree_dirty: sourceTreeDirty,
    external_processing: "deny",
    jev_mode: "fixture",
    budget_micros: 0,
  });
  const stores: LocalConsoleStore[] = [];
  const shadows: ShadowStore[] = [];
  const originalFetch = globalThis.fetch;
  let deniedNetworkRequests = 0;
  let adapterCalls = 0;
  const rejectNetwork = () => {
    deniedNetworkRequests++;
    throw new Error("offline_demo_network_forbidden");
  };
  globalThis.fetch = Object.assign(async () => rejectNetwork(), { preconnect: rejectNetwork });
  try {
    const configs = [
      await json<TrustedConfig>(path.join(FIXTURES, "golden/trusted-config.json")),
      await json<TrustedConfig>(path.join(FIXTURES, "persisted-sample-config.json")),
    ];
    const firstConfig = configs[0];
    assert(firstConfig, "missing_fixture_config");
    const scope = firstConfig.grant.scope;
    const binding = { external_actor: scope.user_id, local_actor: "owner" };
    const context = { actor_ref: scope.user_id, owner_scope: scope, evaluation_period_id: PERIOD };
    for (const config of configs)
      assert(
        config.rights.external_processing === "deny" &&
          config.rights.allowed_processors.length === 0 &&
          config.grant.purpose === "local_brain_processing",
        "fixture_permissions_changed",
      );
    const runtime = async (name: string) => {
      const dir = path.join(root, name);
      await fs.mkdir(dir, { mode: 0o700 });
      const sources = path.join(dir, "sources");
      await fs.mkdir(sources, { mode: 0o700 });
      const database = path.join(dir, "brain.sqlite");
      const shadowPath = path.join(dir, "shadow.sqlite");
      const store = new LocalConsoleStore({ path: database, snapshots: sources, now: NOW });
      stores.push(store);
      const shadow = new ShadowStore({
        databasePath: shadowPath,
        mainDatabasePath: database,
        now: NOW,
        adapter: {
          version: "forbidden-demo-adapter/1",
          async evaluate() {
            adapterCalls++;
            throw new Error("external_processing_denied");
          },
        },
      });
      shadows.push(shadow);
      const settings = {
        store,
        shadow,
        scope,
        actorBinding: binding,
        trustedConfigs: configs,
        importsRoot: path.join(dir, "imports"),
        materialMode: "fixture" as const,
        now: NOW,
      };
      const bridge = new BrainBridge(settings);
      shadow.openPeriod(context);
      return { dir, database, shadowPath, store, shadow, bridge, settings };
    };
    const main = await runtime("runtime");
    const sourceChecks: unknown[] = [];
    const importReceipts: unknown[] = [];
    for (const [index, relative] of ["golden/source-pack", "persisted-sample"].entries()) {
      const trustedConfig = configs[index];
      assert(trustedConfig, "missing_fixture_config");
      const source = path.join(FIXTURES, relative);
      const verified = await verifySourcePackDirectory(source, {
        trustedConfig,
        scope,
        purpose: "local_brain_processing",
        recipient: "brain-local",
        now: new Date(SYNTHETIC_NOW),
      });
      sourceChecks.push({
        fixture: relative,
        contract_digest: verified.manifest.contract_digest,
        payload_digest: verified.payload_digest,
        source_ref: verified.source_ref,
      });
      const imported = await main.bridge.importPack(source);
      const replay = await main.bridge.importPack(source);
      assert(
        imported.status === "accepted" && replay.status === "duplicate",
        "source_import_replay_failed",
      );
      assert(
        canonicalize(imported.consumer_record_refs) === canonicalize(replay.consumer_record_refs),
        "source_mapping_changed_on_replay",
      );
      importReceipts.push(imported, replay);
    }
    const mappings = main.bridge.mappings();
    assert(mappings.length === 2, "expected_two_sources");
    const goldenMapping = mappings.find(
      (row) => row.source_ref.source_id === "22222222-2222-4222-8222-222222222222",
    );
    assert(goldenMapping, "golden_mapping_unavailable");
    const propose = (bridge: BrainBridge, key: string, previous: string | null): Candidate =>
      bridge.propose({
        idempotency_key: key,
        question: "如何通过固定原文、逐字引用和幂等回执构建可恢复的知识加工？",
        mapping_ids: bridge.mappings().map((row) => row.mapping_id),
        previous_revision_id: previous,
        evaluation_period_id: PERIOD,
      });
    const candidate = propose(main.bridge, "demo_first_candidate", null);
    const acceptInput = {
      idempotency_key: "demo_first_acceptance",
      candidate_id: candidate.candidate_id,
      expected_content_sha256: candidate.content_sha256,
      previous_revision_id: null,
      change_reason: SYNTHETIC_ACCEPTANCE,
    };
    const accepted = main.bridge.accept(acceptInput);
    assert(
      accepted.revision_id.startsWith("wiki_") && accepted.exposure_status === "independent",
      "independent_fixture_acceptance_failed",
    );
    assert(
      canonicalize(main.bridge.accept(acceptInput)) === canonicalize(accepted),
      "acceptance_replay_changed",
    );
    const wiki = main.store.readWikiRevision(accepted.revision_id);
    const exported = await main.bridge.exportResult(
      accepted.revision_id,
      path.join(root, "result-pack"),
      options.producerCommit,
    );
    await fs.cp(path.join(root, "result-pack"), path.join(root, "independent-result-copy"), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
    const independent = await verifyResultPackDirectory(path.join(root, "independent-result-copy"));
    assert(
      independent.manifest.payload_digest === exported.pack.manifest.payload_digest &&
        independent.displayText === null,
      "independent_result_verification_failed",
    );
    assert(
      independent.references.claims.every((claim) => claim.text === null && claim.quote === null),
      "processing_grant_leaked_text",
    );
    const dailyBlocked = blocked(
      () =>
        requireDailyBaseline(independent, {
          ownerScope: scope,
          now: new Date(SYNTHETIC_NOW),
          trustedDisplayConfigs: [],
        }),
      "fixture_entered_daily_reader",
    );
    const second = propose(main.bridge, "demo_second_candidate", accepted.revision_id);
    const base = main.bridge.mainlineDigest();
    const request = Buffer.from(
      canonicalize({
        primitive: "WIKI_REL",
        source_refs: mappings.map((row) => row.source_ref),
        wiki_content_sha256: wiki.content_hash,
        candidate_id: second.candidate_id,
        question: second.question,
      }),
    );
    const shadowInput: ShadowInput = {
      owner_scope: scope,
      evaluation_period_id: PERIOD,
      primitive: "WIKI_REL",
      source_refs: mappings.map((row) => row.source_ref),
      request_bytes: request,
      input_cutoff_at: SYNTHETIC_NOW,
      question_version: "wiki-rel/demo-v1",
      model: "offline-fixture",
      model_config_sha256: sha256("fixture-model/1"),
      adapter_version: "offline/1",
      candidate_set_sha256: digest([second.candidate_id]),
      versions: [
        {
          kind: "wiki",
          id: wiki.revision_id,
          version: wiki.content_hash,
          sha256: wiki.content_hash,
        },
      ],
      rights: [
        {
          component_ref: "complete-request",
          request_sha256: sha256(request),
          policy_ref: firstConfig.rights.policy_id,
          local_processing: true,
          external_processing: "deny",
          allowed_processors: [],
          valid_until: firstConfig.grant.valid_until,
        },
      ],
      mode: "fixture",
    };
    const firstRun = main.shadow.run({
      ...shadowInput,
      fixture: { status: "completed", choice: "relevant", confidence: 1 },
    });
    const flippedRun = main.shadow.run({
      ...shadowInput,
      fixture: { status: "completed", choice: "irrelevant", confidence: 0 },
    });
    const afterFlip = main.bridge.mainlineDigest();
    assert(base === afterFlip, "shadow_flip_changed_mainline");
    const policyBlocked = main.shadow.run({ ...shadowInput, mode: "disabled" });
    assert(policyBlocked.status === "policy_blocked", "external_policy_not_blocked");
    main.shadow.close();
    const preservedShadow = path.join(main.dir, "shadow-fixtures-preserved.sqlite");
    await fs.rename(main.shadowPath, preservedShadow);
    const missingShadow = new ShadowStore({
      databasePath: main.shadowPath,
      mainDatabasePath: main.database,
      now: NOW,
    });
    shadows.push(missingShadow);
    const missingBridge = new BrainBridge({ ...main.settings, shadow: missingShadow });
    const afterMissing = missingBridge.mainlineDigest();
    assert(
      base === afterMissing && missingShadow.listRunIds(scope, PERIOD).length === 0,
      "missing_shadow_changed_mainline",
    );
    const missingCoverage = missingShadow.exposureCheck(
      scope.user_id,
      scope,
      PERIOD,
      mappings.map((row) => row.source_ref),
    );
    assert(missingCoverage.exposure_status === "unknown", "missing_exposure_claimed_independence");
    missingShadow.close();
    const restoredShadow = new ShadowStore({
      databasePath: preservedShadow,
      mainDatabasePath: main.database,
      now: NOW,
    });
    shadows.push(restoredShadow);
    const restoredBridge = new BrainBridge({ ...main.settings, shadow: restoredShadow });
    const displayed = restoredShadow.replay({ ...context, run_id: firstRun.run_id });
    const isolated = restoredBridge.accept({
      ...acceptInput,
      idempotency_key: "demo_exposed_acceptance",
      candidate_id: second.candidate_id,
      expected_content_sha256: second.content_sha256,
      previous_revision_id: accepted.revision_id,
    });
    assert(
      isolated.exposure_status === "assisted_exposed" &&
        isolated.text === "" &&
        main.store.listWikiRevisions().length === 1 &&
        restoredBridge.mainlineDigest() === base,
      "exposure_failed_to_isolate_acceptance",
    );
    let exportError = "";
    try {
      await restoredBridge.exportResult(
        accepted.revision_id,
        path.join(root, "forbidden-baseline-export"),
        options.producerCommit,
      );
    } catch (error) {
      exportError = error instanceof Error ? error.message : "unknown";
    }
    assert(exportError === "shadow_exposure_blocks_baseline", "exposed_period_exported_baseline");
    const consumer = new FeedbackConsumer({
      store: main.store,
      scope,
      actorBinding: binding,
      now: NOW,
    });
    const archive = await json<FeedbackEnvelope>(path.join(FIXTURES, "golden/feedback.json"));
    const archiveReceipt = consumer.consume(archive);
    const archiveReplay = consumer.consume(archive);
    assert(
      main.store
        .bridgeRecords("external_behavior")
        .every((row) => row.event_type !== "knowledge.read"),
      "archive_fabricated_read_event",
    );
    const valueGolden = await json<FeedbackEnvelope[]>(
      path.join(FIXTURES, "../value-feedback.json"),
    );
    const valueEvents = valueGolden.map((event, index) => {
      const id = randomUUID();
      return {
        ...event,
        event_id: id,
        idempotency_key: id,
        producer_sequence: index + 2,
        state_revision: index + 2,
        reason: `${SYNTHETIC_ACCEPTANCE} ${event.reason ?? ""}`,
      };
    });
    const valueResult = consumer.consumeBatch(valueEvents);
    if (valueResult.status !== "accepted") await save(root, "FEEDBACK-FAILURE.json", valueResult);
    assert(
      valueResult.status === "accepted" &&
        main.store.bridgeRecords("external_feedback").length === 5,
      "value_feedback_incomplete",
    );
    assert(
      canonicalize(
        main.store
          .bridgeRecords("external_feedback")
          .map((row) => row.decision)
          .sort(),
      ) === canonicalize([...VALUE_EVENT_TYPES].sort()) && main.store.readReadingPlan() === null,
      "external_feedback_polluted_plan",
    );
    const controlRuntime = await runtime("withdrawal-runtime");
    assert(
      (await controlRuntime.bridge.importPack(path.join(FIXTURES, "golden/source-pack"))).status ===
        "accepted",
      "control_fixture_import_failed",
    );
    const controlCandidate = propose(controlRuntime.bridge, "control_candidate", null);
    const controlWiki = controlRuntime.bridge.accept({
      ...acceptInput,
      idempotency_key: "control_acceptance",
      candidate_id: controlCandidate.candidate_id,
      expected_content_sha256: controlCandidate.content_sha256,
    });
    const controls = await json<FeedbackEnvelope[]>(path.join(FIXTURES, "golden/controls.json"));
    const withdrawal = controls[0];
    assert(withdrawal, "withdrawal_fixture_missing");
    const controlConsumer = new FeedbackConsumer({
      store: controlRuntime.store,
      scope,
      actorBinding: binding,
      now: NOW,
    });
    const withdrawalReceipt = controlConsumer.consume(withdrawal);
    const wikiBlocked = blocked(
      () => controlRuntime.store.readWikiRevision(controlWiki.revision_id),
      "withdrawn_wiki_readable",
    );
    assert(controlRuntime.bridge.status().revisions.length === 0, "withdrawn_revision_visible");
    const generationRequests = main.store.bridgeRecords("generation_request");
    for (const row of generationRequests)
      assert(
        typeof row.request_base64 === "string" &&
          sha256(Buffer.from(row.request_base64, "base64")) === row.request_sha256,
        "generation_prompt_hash_mismatch",
      );
    const fingerprint = {
      before_shadow: base,
      after_flipped_fixture: afterFlip,
      after_all_fixtures_missing: afterMissing,
      after_exposed_acceptance: restoredBridge.mainlineDigest(),
      covered_fields: [
        "candidate_id",
        "rank",
        "selected",
        "disposition",
        "reason",
        "wiki.content_sha256",
        "generation_prompt_exact_bytes_sha256",
      ],
      missing_exposure_coverage: missingCoverage,
      candidate_count: main.store.bridgeRecords("candidate").length,
      wiki_count: main.store.listWikiRevisions().length,
    };
    await save(root, "source-conformance.json", sourceChecks);
    await save(root, "candidate.json", {
      synthetic: true,
      acceptance_note: SYNTHETIC_ACCEPTANCE,
      candidate,
    });
    await save(root, "wiki.json", {
      synthetic: true,
      acceptance_note: SYNTHETIC_ACCEPTANCE,
      revision: wiki,
    });
    await save(root, "generation-requests.json", generationRequests);
    await save(root, "mainline-fingerprint.json", fingerprint);
    await save(root, "receipts.json", {
      imports: importReceipts,
      synthetic_acceptance: accepted,
      result: exported.receipt,
      archive: archiveReceipt,
      archive_replay: archiveReplay,
      value_feedback: valueResult,
      withdrawal: withdrawalReceipt,
    });
    await save(root, "feedback-golden.json", {
      synthetic: true,
      never_owner_reading: true,
      archive,
      values: valueEvents,
      withdrawal,
    });
    await save(root, "shadow-runs.json", {
      first: firstRun,
      flipped: flippedRun,
      policy_blocked: policyBlocked,
      replay_receipt: displayed.receipt,
      quarantined_acceptance: isolated,
    });
    await save(root, "exposure-log.json", restoredShadow.exportExposureLog(context));
    assert(
      adapterCalls === 0 && deniedNetworkRequests === 0 && main.store.listJudgments().length === 0,
      "unexpected_external_activity_or_owner_judgment",
    );
    const report = {
      schema_name: "brain-s2-conformance-report",
      schema_version: "1.0",
      status: "passed",
      synthetic: true,
      acceptance_note: SYNTHETIC_ACCEPTANCE,
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      synthetic_event_clock: SYNTHETIC_NOW,
      source_commit: options.producerCommit,
      source_tree_dirty: sourceTreeDirty,
      script_sha256: sha256(await fs.readFile(import.meta.path)),
      source_contract_digest: CONTRACT_DIGEST,
      result_contract_digest: RESULT_CONTRACT_DIGEST,
      result_payload_digest: exported.pack.manifest.payload_digest,
      independent_copy_payload_digest: independent.manifest.payload_digest,
      fingerprints: fingerprint,
      external_processing: "deny",
      adapter_calls: adapterCalls,
      network_attempts: deniedNetworkRequests,
      jev_budget_micros: 0,
      owner_judgments: 0,
      synthetic_wiki_revisions: 1,
      external_value_labels: 5,
      daily_reader_rejection: dailyBlocked,
      exposed_export_rejection: exportError,
      withdrawn_wiki_rejection: wikiBlocked,
      limitations: [
        "Generated engineering fixtures and synthetic acceptance are not actual owner reading or human relevance labels.",
        "Hashes prove consistency, not semantic support, real account delivery, model quality or investment outcomes.",
        "No production deployment, API, model, OStag, OSStack Jev, installed runtime, Vault or third-stage service is used.",
        ...(sourceTreeDirty
          ? [
              "The provided commit identifies the repository base; uncommitted source was exercised. Regenerate after committing for a clean handoff.",
            ]
          : []),
      ],
    };
    await save(root, "REPORT.json", report);
    await fs.writeFile(
      path.join(root, "REPORT.md"),
      `# S2 offline conformance\n\nStatus: passed. Synthetic engineering fixture only; not owner reading or judgment.\n\n- Source commit: ${options.producerCommit}; working tree dirty: ${sourceTreeDirty}.\n- Golden and persisted S1 source packs imported and replayed with stable identities.\n- Existing WikiRevision accepted through BrainBridge; no second Wiki ledger.\n- Result pack copied and independently verified: ${independent.manifest.payload_digest}.\n- Flipped and entirely missing shadow fixtures leave the exact mainline fingerprint unchanged: ${base}.\n- Viewing a fixture persisted exposure, isolated subsequent acceptance, and blocked baseline export.\n- Archive did not fabricate read/value events; all five synthetic PA value labels consumed with plan_id null.\n- Separate withdrawal scenario hides source-derived Wiki content.\n- Network attempts: ${deniedNetworkRequests}; adapter calls: ${adapterCalls}; budget: 0.\n\nSee REPORT.json for limitations and receipts.json for real local commit receipts. Databases and copied source are local synthetic verification artifacts, not a production release.\n`,
      { flag: "wx", mode: 0o600 },
    );
    return report;
  } catch (error) {
    await save(root, "FAILURE.json", {
      status: "failed",
      synthetic: true,
      error_code: error instanceof Error ? error.message : "unknown",
      recorded_at: new Date().toISOString(),
    }).catch(() => {});
    throw error;
  } finally {
    globalThis.fetch = originalFetch;
    for (const shadow of shadows.reverse()) shadow.close();
    for (const store of stores.reverse()) store.close();
  }
}

if (import.meta.main) {
  try {
    const options = parseDemoArguments(Bun.argv.slice(2));
    const result = await runPaBrainS2Demo(options);
    console.log(
      JSON.stringify({
        status: result.status,
        output: options.output,
        source_commit: result.source_commit,
        source_tree_dirty: result.source_tree_dirty,
        fingerprint: result.fingerprints.before_shadow,
        result_payload_digest: result.result_payload_digest,
        synthetic: true,
      }),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : "demo_failed");
    process.exitCode = 1;
  }
}
