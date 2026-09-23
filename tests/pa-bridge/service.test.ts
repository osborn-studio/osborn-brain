import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import type { TrustedConfig } from "../../src/pa-bridge/contracts.ts";
import { sha256 } from "../../src/pa-bridge/contracts.ts";
import { FeedbackConsumer } from "../../src/pa-bridge/feedback.ts";
import {
  requireDailyBaseline,
  verifyResultPackDirectory,
} from "../../src/pa-bridge/result-pack.ts";
import { BrainBridge } from "../../src/pa-bridge/service.ts";
import { ShadowStore } from "../../src/pa-bridge/shadow.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
const fixtures = path.resolve(import.meta.dir, "../fixtures/pa-bridge/s1");
export function fixture() {
  const root = temporaryDirectory("brain-s2-service-");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "sources"));
  const now = () => Date.parse("2026-09-22T12:00:00.000Z");
  const store = new LocalConsoleStore({
    path: path.join(root, "brain.sqlite"),
    snapshots: path.join(root, "sources"),
    now,
  });
  cleanup.push(() => store.close());
  const shadow = new ShadowStore({
    databasePath: path.join(root, "shadow.sqlite"),
    mainDatabasePath: path.join(root, "brain.sqlite"),
    now,
  });
  cleanup.push(() => shadow.close());
  const config = JSON.parse(
    readFileSync(path.join(fixtures, "golden/trusted-config.json"), "utf8"),
  ) as TrustedConfig;
  const bridge = new BrainBridge({
    store,
    shadow,
    scope: config.grant.scope,
    actorBinding: { external_actor: config.grant.scope.user_id, local_actor: "owner" },
    trustedConfigs: [config],
    importsRoot: path.join(root, "imports"),
    materialMode: "fixture",
    now,
  });
  return { root, store, shadow, config, bridge, now };
}

test("PA import preserves identity and raw bytes, replays without renumbering or processing", async () => {
  const f = fixture();
  const pack = path.join(fixtures, "golden/source-pack");
  const first = await f.bridge.importPack(pack);
  const counts = { jobs: f.store.listJobs().length, events: f.store.events().length };
  const second = await f.bridge.importPack(pack);
  expect(first.status).toBe("accepted");
  expect(second.status).toBe("duplicate");
  expect(first.consumer_record_refs).toEqual(second.consumer_record_refs);
  expect(f.bridge.mappings()).toHaveLength(1);
  const mapping = f.bridge.mappings()[0];
  if (!mapping) throw new Error("fixture");
  expect(mapping.source_ref.version_id).toBe("33333333-3333-4333-8333-333333333333");
  expect(mapping.version_id).toStartWith("ver_");
  expect(f.bridge.source(mapping.mapping_id).text).toContain("immutable snapshot");
  expect(f.store.listJobs().length).toBe(counts.jobs);
  expect(f.store.events().length).toBe(counts.events);
  expect(f.store.listJudgments()).toHaveLength(0);
  expect(f.store.listWikiRevisions()).toHaveLength(0);
  expect(() =>
    f.store.createProcessing(mapping.version_id, {
      revision: "blocked",
      skill_version: "1",
      prompt_version: "1",
      config: {},
    }),
  ).toThrow("external_processing_denied");
});

test("withdrawn source is hidden from both bridge and existing snapshot readers", async () => {
  const f = fixture();
  await f.bridge.importPack(path.join(fixtures, "golden/source-pack"));
  const mapping = f.bridge.mappings()[0];
  if (!mapping) throw new Error("fixture");
  f.store.bridgeTransaction(() =>
    f.store.appendBridgeRecord("source_access", mapping.version_id, {
      version_id: mapping.version_id,
      allowed: false,
      valid_until: "2027-01-01T00:00:00Z",
    }),
  );
  expect(() => f.bridge.source(mapping.mapping_id)).toThrow("source_access_blocked");
  expect(() => f.store.readingSnapshot(mapping.version_id)).toThrow("source_access_blocked");
  expect(() => f.store.readSource(mapping.version_id)).toThrow("source_access_blocked");
});

test("accepted processing-only fixture produces a standalone metadata result pack, never a daily PA display", async () => {
  const f = fixture();
  await f.bridge.importPack(path.join(fixtures, "golden/source-pack"));
  const mapping = f.bridge.mappings()[0];
  if (!mapping) throw new Error("fixture");
  const period = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  f.shadow.openPeriod({
    actor_ref: f.config.grant.scope.user_id,
    owner_scope: f.config.grant.scope,
    evaluation_period_id: period,
  });
  const candidate = f.bridge.propose({
    idempotency_key: "export-candidate",
    question: "Local snapshot",
    mapping_ids: [mapping.mapping_id],
    previous_revision_id: null,
    evaluation_period_id: period,
  });
  const accepted = f.bridge.accept({
    idempotency_key: "export-accept",
    candidate_id: candidate.candidate_id,
    expected_content_sha256: candidate.content_sha256,
    previous_revision_id: null,
    change_reason: "Synthetic acceptance.",
  });
  const output = path.join(f.root, "result-pack");
  const exported = await f.bridge.exportResult(accepted.revision_id, output, "1".repeat(40));
  const verified = await verifyResultPackDirectory(output);
  expect(verified.result.revision_id).toBe(accepted.revision_id.replace("wiki_", ""));
  expect(verified.manifest.payload_digest).toBe(exported.receipt.input_sha256);
  expect(verified.displayText).toBeNull();
  expect(
    verified.references.claims.every((claim) => claim.quote === null && claim.text === null),
  ).toBe(true);
  expect(verified.result.evaluation_mode).toBe("fixture");
  expect(() =>
    requireDailyBaseline(verified, {
      ownerScope: f.config.grant.scope,
      now: new Date(f.now()),
      trustedDisplayConfigs: [],
    }),
  ).toThrow();
  await expect(f.bridge.exportResult(accepted.revision_id, output, "1".repeat(40))).rejects.toThrow(
    "unsafe_path",
  );
});

test("quoted candidate requires explicit acceptance into existing WikiRevision and preserves manual baseline", async () => {
  const f = fixture();
  await f.bridge.importPack(path.join(fixtures, "golden/source-pack"));
  const mapping = f.bridge.mappings()[0];
  if (!mapping) throw new Error("fixture");
  const period = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  f.shadow.openPeriod({
    actor_ref: f.config.grant.scope.user_id,
    owner_scope: f.config.grant.scope,
    evaluation_period_id: period,
  });
  const candidate = f.bridge.propose({
    idempotency_key: "first",
    question: "How should durable capture work?",
    mapping_ids: [mapping.mapping_id],
    previous_revision_id: null,
    evaluation_period_id: period,
  });
  expect(f.store.listWikiRevisions()).toHaveLength(0);
  expect(candidate.claim_refs).toHaveLength(2);
  const input = {
    idempotency_key: "accept-first",
    candidate_id: candidate.candidate_id,
    expected_content_sha256: candidate.content_sha256,
    previous_revision_id: null,
    change_reason: "Synthetic owner acceptance for conformance, not live user reading.",
  };
  const accepted = f.bridge.accept(input);
  expect(f.bridge.accept(input)).toEqual(accepted);
  expect(f.store.listWikiRevisions()).toHaveLength(1);
  expect(f.store.readWikiRevision(accepted.revision_id).claim_references[0]).toMatchObject({
    kind: "source_span",
    version_id: mapping.version_id,
  });
  const proposed = f.bridge.propose({
    idempotency_key: "second",
    question: candidate.question,
    mapping_ids: [mapping.mapping_id],
    previous_revision_id: accepted.revision_id,
    evaluation_period_id: period,
  });
  const manual = f.store.saveWikiRevision(
    {
      idempotency_key: "manual",
      question: candidate.question,
      text: "Actual manual baseline is preserved.",
      source_version_ids: [mapping.version_id],
      claim_references: [],
      previous_revision_id: accepted.revision_id,
      change_reason: "Synthetic manual edit.",
      dispute_scope: "None.",
    },
    { paBridgeAccepted: true },
  );
  expect(() =>
    f.bridge.accept({
      ...input,
      idempotency_key: "accept-second",
      candidate_id: proposed.candidate_id,
      expected_content_sha256: proposed.content_sha256,
      previous_revision_id: accepted.revision_id,
    }),
  ).toThrow("revision_conflict");
  expect(f.store.readWikiRevision(manual.revision_id).text).toBe(
    "Actual manual baseline is preserved.",
  );
  expect(f.store.bridgeRecords("conflict")).toHaveLength(1);
});

test("shadow flip and removal cannot change mainline; exposed acceptance is isolated and revoked Wiki stays hidden", async () => {
  const f = fixture();
  await f.bridge.importPack(path.join(fixtures, "golden/source-pack"));
  const mapping = f.bridge.mappings()[0];
  if (!mapping) throw new Error("fixture");
  const period = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const context = {
    actor_ref: f.config.grant.scope.user_id,
    owner_scope: f.config.grant.scope,
    evaluation_period_id: period,
  };
  f.shadow.openPeriod(context);
  const first = f.bridge.propose({
    idempotency_key: "before",
    question: "Snapshot and retry",
    mapping_ids: [mapping.mapping_id],
    previous_revision_id: null,
    evaluation_period_id: period,
  });
  const revision = f.bridge.accept({
    idempotency_key: "first-accept",
    candidate_id: first.candidate_id,
    expected_content_sha256: first.content_sha256,
    previous_revision_id: null,
    change_reason: "Synthetic independent acceptance.",
  });
  const candidate = f.bridge.propose({
    idempotency_key: "after",
    question: first.question,
    mapping_ids: [mapping.mapping_id],
    previous_revision_id: revision.revision_id,
    evaluation_period_id: period,
  });
  const baseline = f.bridge.mainlineDigest();
  const request = Buffer.from(
    JSON.stringify({
      question: "WIKI_REL",
      candidate: candidate.content_sha256,
      source: mapping.source_ref,
    }),
  );
  const input = {
    owner_scope: context.owner_scope,
    evaluation_period_id: period,
    primitive: "WIKI_REL" as const,
    source_refs: [mapping.source_ref],
    request_bytes: request,
    input_cutoff_at: "2026-09-22T08:00:00Z",
    question_version: "wiki-rel/1",
    model: "fixture",
    model_config_sha256: sha256("fixture"),
    adapter_version: "offline/1",
    candidate_set_sha256: sha256(candidate.candidate_id),
    versions: [
      {
        kind: "wiki" as const,
        id: candidate.candidate_id,
        version: candidate.content_sha256,
        sha256: candidate.content_sha256,
      },
    ],
    rights: [
      {
        component_ref: "complete-request",
        request_sha256: sha256(request),
        policy_ref: f.config.rights.policy_id,
        local_processing: true,
        external_processing: "deny" as const,
        allowed_processors: [],
        valid_until: f.config.grant.valid_until,
      },
    ],
    mode: "fixture" as const,
  };
  const firstRun = f.shadow.run({
    ...input,
    fixture: { status: "completed", choice: "relevant", confidence: 1 },
  });
  f.shadow.run({ ...input, fixture: { status: "completed", choice: "irrelevant", confidence: 0 } });
  expect(f.bridge.mainlineDigest()).toBe(baseline);
  const emptyShadow = new ShadowStore({
    databasePath: path.join(f.root, "shadow-with-no-fixtures.sqlite"),
    mainDatabasePath: path.join(f.root, "brain.sqlite"),
    now: f.now,
  });
  try {
    const withoutFixtures = new BrainBridge({ ...f.bridge.options, shadow: emptyShadow });
    expect(withoutFixtures.mainlineDigest()).toBe(baseline);
    // Absence does not invent coverage or allow an acceptance.
    expect(
      emptyShadow.exposureCheck(context.actor_ref, context.owner_scope, period, [
        mapping.source_ref,
      ]).exposure_status,
    ).toBe("unknown");
  } finally {
    emptyShadow.close();
  }
  f.shadow.displayRun({ ...context, run_id: firstRun.run_id });
  const accepted = f.bridge.accept({
    idempotency_key: "exposed",
    candidate_id: candidate.candidate_id,
    expected_content_sha256: candidate.content_sha256,
    previous_revision_id: revision.revision_id,
    change_reason: "Synthetic acceptance after exposure.",
  });
  expect(accepted.exposure_status).toBe("assisted_exposed");
  expect(accepted.text).toBe("");
  expect(f.bridge.mainlineDigest()).toBe(baseline);
  expect(f.store.listWikiRevisions()).toHaveLength(1);
  expect(f.shadow.readQuarantinedAcceptance("exposed")).not.toBeNull();
  expect(f.shadow.exportExposureLog(context).events.length).toBe(1);
  const consumer = new FeedbackConsumer({
    store: f.store,
    scope: f.config.grant.scope,
    actorBinding: { external_actor: f.config.grant.scope.user_id, local_actor: "owner" },
    now: f.now,
  });
  const controls = JSON.parse(readFileSync(path.join(fixtures, "golden/controls.json"), "utf8"));
  consumer.consume(controls[0]);
  expect(() => f.bridge.candidate(candidate.candidate_id)).toThrow();
  expect(f.store.listWikiRevisions()).toHaveLength(0);
  expect(() => f.store.readWikiRevision(revision.revision_id)).toThrow("source_access_blocked");
  expect((await f.bridge.importPack(path.join(fixtures, "golden/source-pack"))).status).toBe(
    "blocked",
  );
});

test("concurrent identical imports bind one mapping and one acceptance receipt", async () => {
  const f = fixture();
  const pack = path.join(fixtures, "golden/source-pack");
  const receipts = await Promise.all([f.bridge.importPack(pack), f.bridge.importPack(pack)]);
  expect(receipts.map((r) => r.status).sort()).toEqual(["accepted", "duplicate"]);
  expect(f.bridge.mappings()).toHaveLength(1);
  expect(f.bridge.records("import_receipt")).toHaveLength(1);
  expect(receipts[0]?.consumer_record_refs).toEqual(receipts[1]?.consumer_record_refs);
});

test("accepting a repeated source span deduplicates inherited references", async () => {
  const f = fixture();
  await f.bridge.importPack(path.join(fixtures, "golden/source-pack"));
  const mapping = f.bridge.mappings()[0];
  if (!mapping) throw new Error("fixture");
  const period = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  f.shadow.openPeriod({
    actor_ref: f.config.grant.scope.user_id,
    owner_scope: f.config.grant.scope,
    evaluation_period_id: period,
  });
  let previous: string | null = null;
  for (let i = 0; i < 3; i++) {
    const candidate = f.bridge.propose({
      idempotency_key: `repeat-${i}`,
      question: "Repeated citation",
      mapping_ids: [mapping.mapping_id],
      previous_revision_id: previous,
      evaluation_period_id: period,
    });
    const accepted = f.bridge.accept({
      idempotency_key: `accept-repeat-${i}`,
      candidate_id: candidate.candidate_id,
      expected_content_sha256: candidate.content_sha256,
      previous_revision_id: previous,
      change_reason: "Synthetic repeat only",
    });
    previous = accepted.revision_id;
    expect(f.store.readWikiRevision(previous).claim_references).toHaveLength(2);
  }
});

test("a persisted fixture runtime cannot be reopened as baseline", async () => {
  const f = fixture();
  await f.bridge.importPack(path.join(fixtures, "golden/source-pack"));
  expect(() => new BrainBridge({ ...f.bridge.options, materialMode: "baseline" })).toThrow(
    "material_mode_conflict",
  );
  expect(f.store.bridgeRecords("material_binding")).toEqual([{ mode: "fixture" }]);
});
