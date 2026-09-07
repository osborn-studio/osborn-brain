import { afterEach, describe, expect, it } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  type CanonicalRegistry,
  createCanonicalObject,
  createEmptyCanonicalRegistry,
  deleteCanonicalObject,
  parseCanonicalId,
} from "../../src/domain/canonical-identity.ts";
import {
  FakeGbrainAdapter,
  GBRAIN_REQUIRED_DOCTOR_CHECKS,
  type GbrainAdapter,
  GbrainCliAdapter,
} from "../../src/integrations/gbrain-adapter.ts";
import { resolveFrozenGbrainUpstreamPath } from "../../src/integrations/gbrain-upstream.ts";
import {
  type CanonicalContentSnapshot,
  materializeCanonicalMarkdown,
} from "../../src/materialization/markdown-materializer.ts";

const ALPHA = parseCanonicalId("cnt_01J00000000000000000000020");
const BETA = parseCanonicalId("cnt_01J00000000000000000000021");
const projectRoot = path.resolve(import.meta.dir, "../..");
const upstreamPath = resolveFrozenGbrainUpstreamPath({ projectRoot });
// A checkout may live under the user's home; engine test state must remain isolated.
const temporaryRoot = realpathSync(tmpdir());
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function createRoots(): Promise<{ home: string; markdown: string }> {
  await mkdir(temporaryRoot, { recursive: true });
  const root = await mkdtemp(path.join(temporaryRoot, "gbrain-adapter-"));
  temporaryDirectories.push(root);
  return { home: path.join(root, "gbrain-home"), markdown: path.join(root, "markdown") };
}

function registry(): CanonicalRegistry {
  let value = createCanonicalObject(createEmptyCanonicalRegistry(), {
    canonicalId: ALPHA,
    objectType: "source",
    path: "notes/alpha.md",
    slug: "notes/alpha",
    occurredAt: "2026-07-18T12:00:00.000Z",
  });
  value = createCanonicalObject(value, {
    canonicalId: BETA,
    objectType: "source",
    path: "notes/beta.md",
    slug: "notes/beta",
    occurredAt: "2026-07-18T12:01:00.000Z",
  });
  return value;
}

function contents(): CanonicalContentSnapshot[] {
  return [
    {
      canonicalId: ALPHA,
      objectType: "source",
      title: "Adapter Alpha",
      maturity: "seed",
      reviewState: "approved",
      confidence: "high",
      sensitivity: "internal",
      providerPolicy: "local_only",
      createdAt: "2026-07-18T12:00:00.000Z",
      provenance: [
        {
          sourceEventId: "evt_01J00000000000000000000020",
          channel: "manual",
          sourceUrl: "fixture://adapter/alpha",
          capturedAt: "2026-07-18T12:00:00.000Z",
        },
      ],
      related: [],
      body: "# Adapter Alpha\n\nALPHAONLY-7KQ2 is the unique real-adapter signal.",
    },
    {
      canonicalId: BETA,
      objectType: "source",
      title: "Adapter Beta",
      maturity: "seed",
      reviewState: "approved",
      confidence: "high",
      sensitivity: "internal",
      providerPolicy: "local_only",
      createdAt: "2026-07-18T12:01:00.000Z",
      provenance: [
        {
          sourceEventId: "evt_01J00000000000000000000021",
          channel: "manual",
          sourceUrl: "fixture://adapter/beta",
          capturedAt: "2026-07-18T12:01:00.000Z",
        },
      ],
      related: [],
      body: "# Adapter Beta\n\nBETADELETE-93XQ is the deletion propagation signal.",
    },
  ];
}

describe("GbrainAdapter contract", () => {
  it("is replaceable with a fake and reports stale state before returning hits", async () => {
    const roots = await createRoots();
    const canonicalRegistry = registry();
    const manifest = await materializeCanonicalMarkdown({
      outputRoot: roots.markdown,
      rawSourceRoots: [],
      registry: canonicalRegistry,
      contents: contents(),
      sourceEventOffset: 2,
      sensitiveSourcesEnabled: false,
    });
    const adapter: GbrainAdapter = new FakeGbrainAdapter([
      {
        canonical_id: ALPHA,
        path: "notes/alpha.md",
        title: "Adapter Alpha",
        excerpt: "ALPHAONLY-7KQ2",
        score: 1,
        source_event_offset: 2,
      },
    ]);
    expect(await (adapter as FakeGbrainAdapter).doctor()).toMatchObject({
      state: "disconnected",
      projection_offset: null,
    });

    expect(
      await adapter.query({
        query: "ALPHAONLY-7KQ2",
        limit: 5,
        requiredEventOffset: 0,
        registry: canonicalRegistry,
      }),
    ).toMatchObject({ state: "disconnected", hits: [] });

    expect(
      await adapter.sync({
        markdownRoot: roots.markdown,
        registry: canonicalRegistry,
        manifest,
      }),
    ).toMatchObject({ state: "ok", projection_offset: 2 });
    expect(await (adapter as FakeGbrainAdapter).doctor()).toMatchObject({
      state: "ok",
      projection_offset: 2,
    });
    const fresh = await adapter.query({
      query: "ALPHAONLY-7KQ2",
      limit: 5,
      requiredEventOffset: 2,
      registry: canonicalRegistry,
    });
    expect(fresh.state).toBe("ok");
    expect(fresh.hits[0]?.canonical_id).toBe(ALPHA);
    expect(fresh.hits[0]).not.toHaveProperty("page_id");
    const stale = await adapter.query({
      query: "ALPHAONLY-7KQ2",
      limit: 5,
      requiredEventOffset: 3,
      registry: canonicalRegistry,
    });
    expect(stale).toMatchObject({ state: "stale", hits: [], projection_offset: 2 });

    const inactiveRegistry = deleteCanonicalObject(canonicalRegistry, {
      canonicalId: BETA,
      occurredAt: "2026-07-18T12:02:00.000Z",
    });
    const inactiveManifest = await materializeCanonicalMarkdown({
      outputRoot: roots.markdown,
      rawSourceRoots: [],
      registry: inactiveRegistry,
      contents: contents(),
      sourceEventOffset: 3,
      sensitiveSourcesEnabled: false,
    });
    const inactiveAdapter: GbrainAdapter = new FakeGbrainAdapter([
      {
        canonical_id: BETA,
        path: "notes/beta.md",
        title: "Adapter Beta",
        excerpt: "BETADELETE-93XQ",
        score: 1,
        source_event_offset: 3,
      },
    ]);
    await inactiveAdapter.sync({
      markdownRoot: roots.markdown,
      registry: inactiveRegistry,
      manifest: inactiveManifest,
    });
    expect(
      await inactiveAdapter.query({
        query: "BETADELETE-93XQ",
        limit: 5,
        requiredEventOffset: 3,
        registry: inactiveRegistry,
      }),
    ).toMatchObject({ state: "mapping_error", hits: [] });
  });

  it("syncs and queries the frozen real PGLite engine without leaking internal IDs", async () => {
    const roots = await createRoots();
    let canonicalRegistry = registry();
    let manifest = await materializeCanonicalMarkdown({
      outputRoot: roots.markdown,
      rawSourceRoots: [],
      registry: canonicalRegistry,
      contents: contents(),
      sourceEventOffset: 2,
      sensitiveSourcesEnabled: false,
    });
    const adapter = new GbrainCliAdapter({
      upstreamPath,
      homePath: roots.home,
      commandTimeoutMs: 120_000,
      queryTimeoutMs: 15_000,
    });

    expect(
      await adapter.sync({
        markdownRoot: roots.markdown,
        registry: canonicalRegistry,
        manifest,
      }),
    ).toMatchObject({ state: "ok", projection_offset: 2 });
    const doctor = await adapter.doctor();
    expect(doctor).toMatchObject({ state: "ok", projection_offset: 2 });
    expect(
      GBRAIN_REQUIRED_DOCTOR_CHECKS.every((check) => doctor.required_checks[check] === "ok"),
    ).toBe(true);
    expect(JSON.stringify(doctor)).not.toMatch(/message|stdout|stderr|path|token|password/i);
    const alpha = await adapter.query({
      query: "ALPHAONLY-7KQ2",
      limit: 5,
      requiredEventOffset: 2,
      registry: canonicalRegistry,
    });
    expect(alpha.state).toBe("ok");
    expect(alpha.hits.some((hit) => hit.canonical_id === ALPHA)).toBe(true);
    expect(Object.keys(alpha.hits[0] ?? {}).sort()).toEqual([
      "canonical_id",
      "excerpt",
      "path",
      "score",
      "source_event_offset",
      "title",
    ]);
    expect(JSON.stringify(alpha)).not.toMatch(/page_id|chunk_id|uuid/i);

    canonicalRegistry = deleteCanonicalObject(canonicalRegistry, {
      canonicalId: BETA,
      occurredAt: "2026-07-18T12:02:00.000Z",
    });
    manifest = await materializeCanonicalMarkdown({
      outputRoot: roots.markdown,
      rawSourceRoots: [],
      registry: canonicalRegistry,
      contents: contents(),
      sourceEventOffset: 3,
      sensitiveSourcesEnabled: false,
    });
    expect(
      await adapter.sync({
        markdownRoot: roots.markdown,
        registry: canonicalRegistry,
        manifest,
      }),
    ).toMatchObject({ state: "ok", projection_offset: 3 });
    const deleted = await adapter.query({
      query: "BETADELETE-93XQ",
      limit: 5,
      requiredEventOffset: 3,
      registry: canonicalRegistry,
    });
    expect(deleted.state).toBe("ok");
    expect(deleted.hits.some((hit) => hit.canonical_id === BETA)).toBe(false);

    const stale = await adapter.query({
      query: "ALPHAONLY-7KQ2",
      limit: 5,
      requiredEventOffset: 4,
      registry: canonicalRegistry,
    });
    expect(stale).toMatchObject({ state: "stale", hits: [], projection_offset: 3 });
    const timeoutAdapter = new GbrainCliAdapter({
      upstreamPath,
      homePath: roots.home,
      commandTimeoutMs: 120_000,
      queryTimeoutMs: 1,
    });
    const timedOut = await timeoutAdapter.query({
      query: "ALPHAONLY-7KQ2",
      limit: 5,
      requiredEventOffset: 3,
      registry: canonicalRegistry,
    });
    expect(timedOut).toMatchObject({ state: "timeout", hits: [] });
  }, 180_000);

  it("rejects a materialized source whose parent directory was replaced by a symlink", async () => {
    const roots = await createRoots();
    const canonicalRegistry = registry();
    const manifest = await materializeCanonicalMarkdown({
      outputRoot: roots.markdown,
      rawSourceRoots: [],
      registry: canonicalRegistry,
      contents: contents(),
      sourceEventOffset: 2,
      sensitiveSourcesEnabled: false,
    });
    const linkedTarget = path.join(path.dirname(roots.markdown), "linked-materialized-notes");
    await rename(path.join(roots.markdown, "notes"), linkedTarget);
    await symlink(linkedTarget, path.join(roots.markdown, "notes"), "dir");
    const adapter = new GbrainCliAdapter({
      upstreamPath,
      homePath: roots.home,
      commandTimeoutMs: 120_000,
    });

    expect(
      await adapter.sync({
        markdownRoot: roots.markdown,
        registry: canonicalRegistry,
        manifest,
      }),
    ).toMatchObject({ state: "error", projection_offset: null });
  }, 30_000);
});
