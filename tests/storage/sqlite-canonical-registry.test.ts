import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  parseCanonicalId,
  resolveCanonicalId,
  resolveLocator,
} from "../../src/domain/canonical-identity.ts";
import type { AppendEventInput, JsonObject } from "../../src/domain/event-ledger.ts";
import { SQLiteCanonicalRegistryProjection } from "../../src/storage/sqlite-canonical-registry.ts";
import { SQLiteEventLedger } from "../../src/storage/sqlite-event-ledger.ts";

const ALPHA = parseCanonicalId("cnt_01J00000000000000000000000");
const BETA = parseCanonicalId("cnt_01J00000000000000000000001");
const GAMMA = parseCanonicalId("cnt_01J00000000000000000000002");

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function createPaths(): Promise<{ ledger: string; projection: string }> {
  const directory = await mkdtemp(path.join(tmpdir(), "osborn-registry-test-"));
  temporaryDirectories.push(directory);
  return {
    ledger: path.join(directory, "ledger.sqlite"),
    projection: path.join(directory, "registry.sqlite"),
  };
}

function canonicalEvent(
  eventType: AppendEventInput["event_type"],
  aggregateId: string,
  minute: number,
  payload: JsonObject,
): AppendEventInput {
  return {
    event_type: eventType,
    aggregate_type: "canonical",
    aggregate_id: aggregateId,
    occurred_at: `2026-07-18T10:${String(minute).padStart(2, "0")}:00.000Z`,
    actor: { actor_type: "system", actor_id: "registry-contract" },
    idempotency_key: `registry:${eventType}:${aggregateId}:${minute}`,
    causation_event_id: null,
    correlation_id: `cor_registry_${minute}`,
    payload,
  };
}

describe("SQLiteCanonicalRegistryProjection", () => {
  it("materializes every A-05 lifecycle transition into SQLite", async () => {
    const paths = await createPaths();
    const ledger = new SQLiteEventLedger({ path: paths.ledger });
    await ledger.append(
      canonicalEvent("canonical.created", ALPHA, 0, {
        canonical_id: ALPHA,
        object_type: "decision",
        path: "decisions/alpha.md",
        slug: "decisions/alpha",
      }),
    );
    await ledger.append(
      canonicalEvent("canonical.renamed", ALPHA, 1, {
        canonical_id: ALPHA,
        old_slug: "decisions/alpha",
        new_slug: "decisions/alpha-renamed",
      }),
    );
    await ledger.append(
      canonicalEvent("canonical.moved", ALPHA, 2, {
        canonical_id: ALPHA,
        old_path: "decisions/alpha.md",
        new_path: "archive/alpha-renamed.md",
      }),
    );
    await ledger.append(
      canonicalEvent("canonical.created", BETA, 3, {
        canonical_id: BETA,
        object_type: "decision",
        path: "decisions/beta.md",
        slug: "decisions/beta",
      }),
    );
    await ledger.append(
      canonicalEvent("canonical.split", ALPHA, 4, {
        source_id: ALPHA,
        branches: [
          {
            canonical_id: GAMMA,
            object_type: "evidence",
            path: "evidence/gamma.md",
            slug: "evidence/gamma",
          },
        ],
      }),
    );
    await ledger.append(
      canonicalEvent("canonical.deleted", GAMMA, 5, {
        canonical_id: GAMMA,
        reason: "fixture_cleanup",
      }),
    );
    await ledger.append(
      canonicalEvent("canonical.restored", GAMMA, 6, {
        canonical_id: GAMMA,
        path: "evidence/gamma-restored.md",
        slug: "evidence/gamma-restored",
      }),
    );
    await ledger.append(
      canonicalEvent("canonical.merged", ALPHA, 7, {
        survivor_id: ALPHA,
        loser_id: BETA,
      }),
    );

    const projection = new SQLiteCanonicalRegistryProjection({
      path: paths.projection,
      readBatchSize: 2,
    });
    const checkpoint = await projection.rebuild(ledger);
    const registry = projection.readRegistry();

    expect(checkpoint).toMatchObject({ last_offset: 8, event_count: 8 });
    expect(checkpoint.registry_checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(registry.objects).toHaveLength(3);
    expect(registry.objects.find((object) => object.canonicalId === ALPHA)).toMatchObject({
      currentPath: "archive/alpha-renamed.md",
      currentSlug: "decisions/alpha-renamed",
      lifecycle: "active",
    });
    expect(registry.objects.find((object) => object.canonicalId === BETA)).toMatchObject({
      currentPath: null,
      currentSlug: null,
      lifecycle: "tombstone",
      mergedInto: ALPHA,
    });
    expect(registry.objects.find((object) => object.canonicalId === GAMMA)).toMatchObject({
      currentPath: "evidence/gamma-restored.md",
      currentSlug: "evidence/gamma-restored",
      lifecycle: "active",
      derivedFrom: [ALPHA],
    });
    expect(resolveLocator(registry, "path", "decisions/alpha.md")).toBe(ALPHA);
    expect(resolveLocator(registry, "slug", "decisions/beta")).toBe(ALPHA);
    expect(resolveLocator(registry, "path", "evidence/gamma.md")).toBe(GAMMA);
    expect(resolveCanonicalId(registry, BETA)).toBe(ALPHA);

    projection.close();
    ledger.close();
  });

  it("rebuilds an identical checksum after the projection database is deleted", async () => {
    const paths = await createPaths();
    const ledger = new SQLiteEventLedger({ path: paths.ledger });
    await ledger.append(
      canonicalEvent("canonical.created", ALPHA, 0, {
        canonical_id: ALPHA,
        object_type: "decision",
        path: "decisions/alpha.md",
        slug: "decisions/alpha",
      }),
    );
    await ledger.append(
      canonicalEvent("canonical.deleted", ALPHA, 1, {
        canonical_id: ALPHA,
        reason: "rebuild_test",
      }),
    );

    const firstProjection = new SQLiteCanonicalRegistryProjection({ path: paths.projection });
    const beforeDelete = await firstProjection.rebuild(ledger);
    const beforeDeleteRegistry = firstProjection.readRegistry();
    firstProjection.close();
    await Promise.all([
      rm(paths.projection, { force: true }),
      rm(`${paths.projection}-wal`, { force: true }),
      rm(`${paths.projection}-shm`, { force: true }),
    ]);

    const rebuiltProjection = new SQLiteCanonicalRegistryProjection({ path: paths.projection });
    const afterDelete = await rebuiltProjection.rebuild(ledger);

    expect(afterDelete).toEqual(beforeDelete);
    expect(rebuiltProjection.readRegistry()).toEqual(beforeDeleteRegistry);
    expect(rebuiltProjection.readRegistry().objects[0]).toMatchObject({
      canonicalId: ALPHA,
      lifecycle: "tombstone",
      currentPath: null,
      currentSlug: null,
    });
    rebuiltProjection.close();
    ledger.close();
  });

  it("rejects redirect-loop attempts without replacing a valid projection", async () => {
    const paths = await createPaths();
    const ledger = new SQLiteEventLedger({ path: paths.ledger });
    await ledger.append(
      canonicalEvent("canonical.created", ALPHA, 0, {
        canonical_id: ALPHA,
        object_type: "decision",
        path: "decisions/alpha.md",
        slug: "decisions/alpha",
      }),
    );
    await ledger.append(
      canonicalEvent("canonical.created", BETA, 1, {
        canonical_id: BETA,
        object_type: "decision",
        path: "decisions/beta.md",
        slug: "decisions/beta",
      }),
    );
    await ledger.append(
      canonicalEvent("canonical.merged", ALPHA, 2, {
        survivor_id: ALPHA,
        loser_id: BETA,
      }),
    );
    const projection = new SQLiteCanonicalRegistryProjection({ path: paths.projection });
    const validCheckpoint = await projection.rebuild(ledger);
    const validRegistry = projection.readRegistry();

    await ledger.append(
      canonicalEvent("canonical.merged", BETA, 3, {
        survivor_id: BETA,
        loser_id: ALPHA,
      }),
    );
    await expect(projection.rebuild(ledger)).rejects.toThrow("is not active");
    expect(projection.readCheckpoint()).toEqual(validCheckpoint);
    expect(projection.readRegistry()).toEqual(validRegistry);
    projection.close();

    const raw = new Database(paths.projection);
    expect(() =>
      raw.run(
        `UPDATE canonical_objects
         SET lifecycle = 'tombstone', current_path = NULL, current_slug = NULL, merged_into = ?
         WHERE canonical_id = ?`,
        [BETA, ALPHA],
      ),
    ).toThrow("canonical redirect cycle");
    expect(() =>
      raw.run("UPDATE canonical_objects SET current_path = ? WHERE canonical_id = ?", [
        "invalid/tombstone.md",
        BETA,
      ]),
    ).toThrow();
    raw.run("UPDATE canonical_objects SET updated_at = ? WHERE canonical_id = ?", [
      "2026-07-18T10:30:00.000Z",
      ALPHA,
    ]);
    raw.close(true);

    const corruptedProjection = new SQLiteCanonicalRegistryProjection({ path: paths.projection });
    expect(() => corruptedProjection.readRegistry()).toThrow("checksum does not match");
    corruptedProjection.close();
    ledger.close();
  });

  it("rejects an aggregate/payload identity mismatch without replacing the projection", async () => {
    const paths = await createPaths();
    const ledger = new SQLiteEventLedger({ path: paths.ledger });
    await ledger.append(
      canonicalEvent("canonical.created", ALPHA, 0, {
        canonical_id: ALPHA,
        object_type: "decision",
        path: "decisions/alpha.md",
        slug: "decisions/alpha",
      }),
    );
    const projection = new SQLiteCanonicalRegistryProjection({ path: paths.projection });
    const validCheckpoint = await projection.rebuild(ledger);
    const validRegistry = projection.readRegistry();

    await ledger.append(
      canonicalEvent("canonical.renamed", ALPHA, 1, {
        canonical_id: BETA,
        new_slug: "invalid/mismatch",
      }),
    );
    await expect(projection.rebuild(ledger)).rejects.toThrow("does not match payload identity");
    expect(projection.readCheckpoint()).toEqual(validCheckpoint);
    expect(projection.readRegistry()).toEqual(validRegistry);
    projection.close();
    ledger.close();
  });
});
