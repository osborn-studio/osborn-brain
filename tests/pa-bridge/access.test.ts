import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { handleControlApi, SessionManager } from "../../src/local-console/api.ts";
import { ConsoleControl } from "../../src/local-console/control.ts";
import type { ArticleReader } from "../../src/local-console/reader.ts";
import {
  LocalConsoleStore,
  type OwnerJudgmentInput,
  type WikiRevisionInput,
} from "../../src/local-console/store.ts";
import {
  canonicalize,
  digest,
  type FeedbackEnvelope,
  type Manifest,
  parseStrict,
  type SourceRecord,
  sha256,
} from "../../src/pa-bridge/contracts.ts";
import { FeedbackConsumer } from "../../src/pa-bridge/feedback.ts";
import { BrainBridge } from "../../src/pa-bridge/service.ts";
import { ShadowStore } from "../../src/pa-bridge/shadow.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const fixtureRoot = resolve(import.meta.dir, "../fixtures/pa-bridge/s1/golden");
const source = parseStrict(
  readFileSync(join(fixtureRoot, "source-pack/source.json")),
) as SourceRecord;
const controlEvents = parseStrict(
  readFileSync(join(fixtureRoot, "controls.json")),
) as FeedbackEnvelope[];
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});
async function fixture() {
  const root = temporaryDirectory("brain-s2-access-");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "snapshots"));
  let time = Date.parse("2026-09-22T12:00:00.000Z");
  const store = new LocalConsoleStore({
    path: join(root, "brain.sqlite"),
    snapshots: join(root, "snapshots"),
    now: () => time,
  });
  cleanups.push(() => store.close());
  const ids = await store.ingest({
    locator: join(fixtureRoot, "source-pack/snapshots/raw.txt"),
    allowlist: [fixtureRoot],
    sourceKey: "pa:synthetic-access-test",
  });
  store.appendBridgeRecord("mapping", "synthetic_access_mapping", {
    mapping_id: "synthetic_access_mapping",
    source_ref: source.source_ref,
    source_record: source,
    ...ids,
    received_at: new Date(time).toISOString(),
  });
  store.appendBridgeRecord("source_access", "synthetic_access_grant", {
    version_id: ids.version_id,
    allowed: true,
    valid_until: source.grant.valid_until,
  });
  const wikiInput: WikiRevisionInput = {
    idempotency_key: "synthetic_wiki",
    question: "Synthetic access test",
    text: "Synthetic quoted source material; not a real owner judgment.",
    source_version_ids: [ids.version_id],
    claim_references: [],
    previous_revision_id: null,
    change_reason: "Synthetic acceptance fixture",
    dispute_scope: "None",
  };
  const judgmentInput: OwnerJudgmentInput = {
    idempotency_key: "synthetic_judgment",
    ...ids,
    artifact_id: null,
    question: "Synthetic access test",
    text: "Synthetic source quote",
    decision: "review",
    reason: "Test only",
  };
  store.appendBridgeRecord("binding", "owner", {
    scope: source.source_ref.owner_scope,
    actor: { external_actor: source.source_ref.owner_scope.user_id, local_actor: "owner" },
  });
  const consumer = new FeedbackConsumer({
    store,
    scope: source.source_ref.owner_scope,
    actorBinding: { external_actor: source.source_ref.owner_scope.user_id, local_actor: "owner" },
    now: () => time,
  });
  const console = new ConsoleControl({
    store,
    pipeline: () => {
      throw new Error("provider_must_not_run");
    },
    reader: {
      read() {
        throw new Error("provider_must_not_run");
      },
    } as unknown as ArticleReader,
  });
  const sessions = new SessionManager();
  const origin = "http://127.0.0.1:43127";
  const session = sessions.issue(origin);
  const headers = {
    Cookie: session.cookie.split(";")[0] ?? "",
    Origin: origin,
    "X-CSRF-Token": session.csrf,
    "Content-Type": "application/json",
  };
  const call = (route: string, body?: unknown) => {
    const url = new URL(route, origin);
    return handleControlApi(
      new Request(url, {
        headers,
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      }),
      url,
      sessions,
      console,
    );
  };
  return {
    root,
    store,
    ids,
    consumer,
    console,
    wikiInput,
    judgmentInput,
    call,
    expire: () => {
      time = Date.parse("2028-01-01T00:00:00Z");
    },
    withdraw: () => {
      const event = controlEvents[0];
      if (!event) throw new Error("fixture missing");
      consumer.consume(event);
    },
  };
}

test("source withdrawal blocks Wiki/judgment direct reads, list projection and idempotent replay", async () => {
  const f = await fixture();
  const wiki = f.store.saveWikiRevision(f.wikiInput, { paBridgeAccepted: true });
  const judgment = f.store.saveJudgment(f.judgmentInput);
  expect(f.store.saveWikiRevision(f.wikiInput, { paBridgeAccepted: true }).revision_id).toBe(
    wiki.revision_id,
  );
  expect(f.store.saveJudgment(f.judgmentInput).judgment_id).toBe(judgment.judgment_id);
  f.withdraw();
  expect(() => f.store.saveWikiRevision(f.wikiInput, { paBridgeAccepted: true })).toThrow(
    "source_access_blocked",
  );
  expect(() => f.store.saveWikiRevision(f.wikiInput)).toThrow("source_access_blocked");
  expect(() => f.store.saveJudgment(f.judgmentInput)).toThrow("source_access_blocked");
  expect(() => f.store.readWikiRevision(wiki.revision_id)).toThrow("source_access_blocked");
  expect(() => f.store.readJudgment(judgment.judgment_id)).toThrow("source_access_blocked");
  expect(f.store.listWikiRevisions()).toHaveLength(0);
  expect(f.store.listJudgments()).toHaveLength(0);
  expect(() => f.store.readingSnapshotMetadata(f.ids.version_id)).toThrow("source_access_blocked");
  expect(() => f.store.readSource(f.ids.version_id)).toThrow("source_access_blocked");
});

test("ordinary Wiki API cannot bypass bridge acceptance or inject its internal capability", async () => {
  const f = await fixture();
  expect(() => f.store.saveWikiRevision(f.wikiInput)).toThrow("bridge_acceptance_required");
  expect(() => f.console.saveWikiRevision(f.wikiInput)).toThrow("bridge_acceptance_required");
  const blocked = await f.call("/api/wiki-revisions", f.wikiInput);
  expect(blocked.status).toBeGreaterThanOrEqual(400);
  const forged = await f.call("/api/wiki-revisions", { ...f.wikiInput, paBridgeAccepted: true });
  expect(forged.status).toBe(400);
  expect(f.store.listWikiRevisions()).toHaveLength(0);
  const internal = f.store.saveWikiRevision(f.wikiInput, { paBridgeAccepted: true });
  expect(internal.revision_id).toStartWith("wiki_");
});

test("existing HTTP list/read/write replay endpoints do not reveal withdrawn derived content", async () => {
  const f = await fixture();
  const wiki = f.store.saveWikiRevision(f.wikiInput, { paBridgeAccepted: true });
  const judgment = f.store.saveJudgment(f.judgmentInput);
  expect((await f.call(`/api/wiki-revisions/${wiki.revision_id}`)).status).toBe(200);
  expect((await f.call(`/api/judgments/${judgment.judgment_id}`)).status).toBe(200);
  f.withdraw();
  for (const [route, input] of [
    [`/api/wiki-revisions/${wiki.revision_id}`, undefined],
    [`/api/judgments/${judgment.judgment_id}`, undefined],
    ["/api/wiki-revisions", f.wikiInput],
    ["/api/judgments", f.judgmentInput],
  ] as const) {
    const response = await f.call(route, input);
    expect(response.status).toBeGreaterThanOrEqual(400);
    const text = await response.text();
    expect(text).not.toContain(f.wikiInput.text);
    expect(text).not.toContain(f.judgmentInput.text);
  }
  expect(await (await f.call("/api/wiki-revisions")).json()).toEqual([]);
  expect(await (await f.call("/api/judgments")).json()).toEqual([]);
});

test("permission expiry blocks derived reads and replays even without receiving a control event", async () => {
  const f = await fixture();
  const wiki = f.store.saveWikiRevision(f.wikiInput, { paBridgeAccepted: true });
  const judgment = f.store.saveJudgment(f.judgmentInput);
  f.expire();
  expect(() => f.store.readWikiRevision(wiki.revision_id)).toThrow("source_access_blocked");
  expect(() => f.store.readJudgment(judgment.judgment_id)).toThrow("source_access_blocked");
  expect(() => f.store.saveWikiRevision(f.wikiInput, { paBridgeAccepted: true })).toThrow(
    "source_access_blocked",
  );
  expect(() => f.store.saveJudgment(f.judgmentInput)).toThrow("source_access_blocked");
});

test("a candidate retaining parent Wiki text cannot expose a withdrawn parent source through a still-visible new source", async () => {
  const f = await fixture();
  const prior = f.store.saveWikiRevision(f.wikiInput, { paBridgeAccepted: true });
  const second = structuredClone(source);
  second.source_ref.source_id = "d0000000-0000-4000-8000-000000000001";
  second.source_ref.version_id = "d0000000-0000-4000-8000-000000000002";
  second.source_version.source_id = second.source_ref.source_id;
  second.source_version.version_id = second.source_ref.version_id;
  second.grant.input_selector.source_ids = [second.source_ref.source_id];
  const inputRoot = join(f.root, "input");
  mkdirSync(inputRoot);
  const locator = join(inputRoot, "second.txt");
  writeFileSync(locator, readFileSync(join(fixtureRoot, "source-pack/snapshots/raw.txt")));
  const ids = await f.store.ingest({
    locator,
    allowlist: [inputRoot],
    sourceKey: "pa:synthetic-child-source",
  });
  f.store.appendBridgeRecord("mapping", "synthetic_child_mapping", {
    mapping_id: "synthetic_child_mapping",
    source_ref: second.source_ref,
    source_record: second,
    ...ids,
    received_at: "2026-09-22T12:00:00.000Z",
    origin_pack_id: "d0000000-0000-4000-8000-000000000003",
  });
  f.store.appendBridgeRecord("source_access", "synthetic_child_access", {
    version_id: ids.version_id,
    allowed: true,
    valid_until: second.grant.valid_until,
  });
  const now = () => Date.parse("2026-09-22T12:00:00.000Z");
  const shadow = new ShadowStore({
    databasePath: join(f.root, "shadow.sqlite"),
    mainDatabasePath: join(f.root, "brain.sqlite"),
    now,
  });
  cleanups.push(() => shadow.close());
  const bridge = new BrainBridge({
    store: f.store,
    shadow,
    scope: source.source_ref.owner_scope,
    actorBinding: { external_actor: source.source_ref.owner_scope.user_id, local_actor: "owner" },
    trustedConfigs: [
      { rights: source.rights, grant: source.grant },
      { rights: second.rights, grant: second.grant },
    ],
    importsRoot: join(f.root, "imports"),
    materialMode: "fixture",
    now,
  });
  const candidate = bridge.propose({
    idempotency_key: "child-candidate",
    question: f.wikiInput.question,
    mapping_ids: ["synthetic_child_mapping"],
    previous_revision_id: prior.revision_id,
    evaluation_period_id: "d0000000-0000-4000-8000-000000000004",
  });
  expect(candidate.text).toContain(f.wikiInput.text);
  f.withdraw();
  expect(bridge.source("synthetic_child_mapping").text).toContain("immutable snapshot");
  expect(() => bridge.candidate(candidate.candidate_id)).toThrow();
  expect(bridge.status().candidates).toHaveLength(0);
});

test("legacy Wiki HTTP cannot relabel a PA parent as local; internal acceptance must retain parent references", async () => {
  const f = await fixture();
  const parent = f.store.saveWikiRevision(f.wikiInput, { paBridgeAccepted: true });
  const inputRoot = join(f.root, "local-input");
  mkdirSync(inputRoot);
  const locator = join(inputRoot, "local.txt");
  writeFileSync(
    locator,
    "Synthetic unrelated local source, used only for a provenance bypass regression.",
  );
  const local = await f.store.ingest({
    locator,
    allowlist: [inputRoot],
    sourceKey: "local:synthetic-parent-bypass",
  });
  const attempted: WikiRevisionInput = {
    ...f.wikiInput,
    idempotency_key: "attempt-relabel-parent",
    text: `${parent.text}\nSynthetic local amendment.`,
    source_version_ids: [local.version_id],
    previous_revision_id: parent.revision_id,
  };
  expect(() => f.store.saveWikiRevision(attempted)).toThrow("bridge_acceptance_required");
  const response = await f.call("/api/wiki-revisions", attempted);
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: { code: "bridge_acceptance_required" } });
  expect(() => f.store.saveWikiRevision(attempted, { paBridgeAccepted: true })).toThrow(
    "binding_mismatch",
  );
  expect(f.store.listWikiRevisions()).toHaveLength(1);
});

test("same-body PA versions keep independent local identities, expiry and exact citation targets", async () => {
  const root = temporaryDirectory("brain-s2-same-body-");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "snapshots"));
  let time = Date.parse("2026-09-22T12:00:00.000Z");
  const now = () => time;
  const store = new LocalConsoleStore({
    path: join(root, "brain.sqlite"),
    snapshots: join(root, "snapshots"),
    now,
  });
  cleanups.push(() => store.close());
  const shadow = new ShadowStore({
    databasePath: join(root, "shadow.sqlite"),
    mainDatabasePath: join(root, "brain.sqlite"),
    now,
  });
  cleanups.push(() => shadow.close());
  const firstRecord = structuredClone(source);
  firstRecord.grant.valid_until = "2026-09-22T12:00:10.000Z";
  const secondRecord = structuredClone(source);
  secondRecord.source_ref.version_id = "d0000000-0000-4000-8000-000000000020";
  secondRecord.source_version.version_id = secondRecord.source_ref.version_id;
  secondRecord.source_version.supersedes_version_id = firstRecord.source_ref.version_id;
  secondRecord.grant.grant_id = "d0000000-0000-4000-8000-000000000021";
  const configs = [firstRecord, secondRecord].map((record) => ({
    rights: record.rights,
    grant: record.grant,
  }));
  const bridge = new BrainBridge({
    store,
    shadow,
    scope: source.source_ref.owner_scope,
    actorBinding: { external_actor: source.source_ref.owner_scope.user_id, local_actor: "owner" },
    trustedConfigs: configs,
    importsRoot: join(root, "imports"),
    materialMode: "fixture",
    now,
  });
  function pack(record: SourceRecord, name: string, packId: string) {
    const directory = join(root, name);
    mkdirSync(directory);
    mkdirSync(join(directory, "snapshots"));
    const files: { [key: string]: Buffer } = {
      "snapshots/raw.txt": readFileSync(join(fixtureRoot, "source-pack/snapshots/raw.txt")),
      "source.json": Buffer.from(canonicalize(record)),
    };
    const payload = Object.keys(files)
      .sort()
      .map((relative_path) => {
        const bytes = files[relative_path];
        if (!bytes) throw new Error("fixture missing");
        writeFileSync(join(directory, relative_path), bytes);
        return {
          relative_path,
          media_type: relative_path.endsWith(".json")
            ? "application/json"
            : "text/plain; charset=utf-8",
          size_bytes: bytes.length,
          sha256: sha256(bytes),
        };
      });
    const manifest = parseStrict(
      readFileSync(join(fixtureRoot, "source-pack/manifest.json")),
    ) as Manifest;
    manifest.pack_id = packId;
    manifest.payload_manifest = payload;
    manifest.payload_digest = digest(payload);
    manifest.export_policy_ref = record.grant.grant_id;
    writeFileSync(join(directory, "manifest.json"), canonicalize(manifest));
    return directory;
  }
  const first = await bridge.importPack(
    pack(firstRecord, "v1", "d0000000-0000-4000-8000-000000000022"),
  );
  expect(first.status).toBe("accepted");
  const firstId = first.consumer_record_refs[0];
  if (!firstId) throw new Error("fixture missing");
  const mapping1 = bridge.mapping(firstId);
  time += 11_000;
  expect(() => bridge.source(firstId)).toThrow("source_access_blocked");
  const second = await bridge.importPack(
    pack(secondRecord, "v2", "d0000000-0000-4000-8000-000000000023"),
  );
  expect(second.status).toBe("accepted");
  const secondId = second.consumer_record_refs[0];
  if (!secondId) throw new Error("fixture missing");
  const mapping2 = bridge.mapping(secondId);
  expect(mapping2.source_ref.source_id).toBe(mapping1.source_ref.source_id);
  expect(mapping2.source_ref.raw_sha256).toBe(mapping1.source_ref.raw_sha256);
  expect(mapping2.version_id).not.toBe(mapping1.version_id);
  expect(mapping2.canonical_id).not.toBe(mapping1.canonical_id);
  expect(() => store.readSource(mapping1.version_id)).toThrow("source_access_blocked");
  expect(bridge.source(secondId).text).toContain("immutable snapshot");
  const period = "d0000000-0000-4000-8000-000000000024";
  shadow.openPeriod({
    actor_ref: source.source_ref.owner_scope.user_id,
    owner_scope: source.source_ref.owner_scope,
    evaluation_period_id: period,
  });
  const candidate = bridge.propose({
    idempotency_key: "same-body-v2",
    question: "Synthetic second version only",
    mapping_ids: [secondId],
    previous_revision_id: null,
    evaluation_period_id: period,
  });
  const accepted = bridge.accept({
    idempotency_key: "same-body-accept",
    candidate_id: candidate.candidate_id,
    expected_content_sha256: candidate.content_sha256,
    previous_revision_id: null,
    change_reason: "Synthetic conformance acceptance",
  });
  const rendered = bridge
    .status()
    .revisions.find((row) => row.revision_id === accepted.revision_id);
  expect(rendered?.claim_refs?.map((claim) => claim.mapping_id)).toEqual(
    candidate.claim_refs.map(() => secondId),
  );
});
