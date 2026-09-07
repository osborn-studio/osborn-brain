import { describe, expect, it } from "bun:test";

import {
  type CanonicalId,
  CanonicalIdentityError,
  type CanonicalIdentityErrorCode,
  type CanonicalRegistry,
  createCanonicalObject,
  createEmptyCanonicalRegistry,
  deleteCanonicalObject,
  mergeCanonicalObjects,
  moveCanonicalObject,
  parseCanonicalId,
  renameCanonicalObject,
  resolveCanonicalId,
  resolveLocator,
  restoreCanonicalObject,
  splitCanonicalObject,
  validateCanonicalRegistry,
} from "../../src/domain/canonical-identity.ts";

const ALPHA = parseCanonicalId("cnt_01J00000000000000000000000");
const BETA = parseCanonicalId("cnt_01J00000000000000000000001");
const GAMMA = parseCanonicalId("cnt_01J00000000000000000000002");
const DELTA = parseCanonicalId("cnt_01J00000000000000000000003");

function createAlpha(registry = createEmptyCanonicalRegistry()): CanonicalRegistry {
  return createCanonicalObject(registry, {
    canonicalId: ALPHA,
    objectType: "decision",
    path: "decisions/alpha.md",
    slug: "decisions/alpha",
    occurredAt: "2026-07-18T10:00:00.000Z",
  });
}

function expectIdentityError(code: CanonicalIdentityErrorCode, action: () => unknown): void {
  try {
    action();
    throw new Error(`Expected CanonicalIdentityError(${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(CanonicalIdentityError);
    expect((error as CanonicalIdentityError).code).toBe(code);
  }
}

describe("canonical identity lifecycle", () => {
  it("creates one active object with an opaque public ID", () => {
    const registry = createAlpha();
    const object = registry.objects[0];

    expect(object).toEqual({
      canonicalId: ALPHA,
      objectType: "decision",
      currentPath: "decisions/alpha.md",
      currentSlug: "decisions/alpha",
      lifecycle: "active",
      mergedInto: null,
      derivedFrom: [],
      createdAt: "2026-07-18T10:00:00.000Z",
      updatedAt: "2026-07-18T10:00:00.000Z",
    });
    expect(String(object?.canonicalId)).not.toMatch(/^\d+$/);
    expect(validateCanonicalRegistry(registry)).toBe(registry);
  });

  it("keeps canonical_id stable across rename and move and preserves both aliases", () => {
    const renamed = renameCanonicalObject(createAlpha(), {
      canonicalId: ALPHA,
      newSlug: "decisions/alpha-renamed",
      occurredAt: "2026-07-18T10:01:00.000Z",
    });
    const moved = moveCanonicalObject(renamed, {
      canonicalId: ALPHA,
      newPath: "archive/alpha-renamed.md",
      occurredAt: "2026-07-18T10:02:00.000Z",
    });

    expect(moved.objects[0]?.canonicalId).toBe(ALPHA);
    expect(moved.objects[0]?.currentSlug).toBe("decisions/alpha-renamed");
    expect(moved.objects[0]?.currentPath).toBe("archive/alpha-renamed.md");
    expect(resolveLocator(moved, "slug", "decisions/alpha")).toBe(ALPHA);
    expect(resolveLocator(moved, "slug", "decisions/alpha-renamed")).toBe(ALPHA);
    expect(resolveLocator(moved, "path", "decisions/alpha.md")).toBe(ALPHA);
    expect(resolveLocator(moved, "path", "archive/alpha-renamed.md")).toBe(ALPHA);
  });

  it("merges into an explicit survivor and redirects the loser without changing the survivor ID", () => {
    const withBeta = createCanonicalObject(createAlpha(), {
      canonicalId: BETA,
      objectType: "decision",
      path: "decisions/beta.md",
      slug: "decisions/beta",
      occurredAt: "2026-07-18T10:01:00.000Z",
    });
    const merged = mergeCanonicalObjects(withBeta, {
      survivorId: ALPHA,
      loserId: BETA,
      occurredAt: "2026-07-18T10:02:00.000Z",
    });

    expect(merged.objects.find((object) => object.canonicalId === ALPHA)).toMatchObject({
      lifecycle: "active",
      updatedAt: "2026-07-18T10:02:00.000Z",
    });
    expect(merged.objects.find((object) => object.canonicalId === BETA)).toMatchObject({
      canonicalId: BETA,
      currentPath: null,
      currentSlug: null,
      lifecycle: "tombstone",
      mergedInto: ALPHA,
    });
    expect(resolveCanonicalId(merged, BETA)).toBe(ALPHA);
    expect(resolveLocator(merged, "slug", "decisions/beta")).toBe(ALPHA);
    expectIdentityError("same_merge_identity", () =>
      mergeCanonicalObjects(merged, {
        survivorId: ALPHA,
        loserId: ALPHA,
        occurredAt: "2026-07-18T10:03:00.000Z",
      }),
    );
  });

  it("splits into newly issued IDs while retaining the original object", () => {
    const split = splitCanonicalObject(createAlpha(), {
      sourceId: ALPHA,
      occurredAt: "2026-07-18T10:01:00.000Z",
      branches: [
        {
          canonicalId: BETA,
          objectType: "evidence",
          path: "evidence/beta.md",
          slug: "evidence/beta",
        },
        {
          canonicalId: GAMMA,
          objectType: "evidence",
          path: "evidence/gamma.md",
          slug: "evidence/gamma",
        },
      ],
    });

    expect(split.objects.find((object) => object.canonicalId === ALPHA)?.lifecycle).toBe("active");
    expect(split.objects.find((object) => object.canonicalId === BETA)?.derivedFrom).toEqual([
      ALPHA,
    ]);
    expect(split.objects.find((object) => object.canonicalId === GAMMA)?.derivedFrom).toEqual([
      ALPHA,
    ]);
    expectIdentityError("duplicate_canonical_id", () =>
      splitCanonicalObject(split, {
        sourceId: ALPHA,
        occurredAt: "2026-07-18T10:02:00.000Z",
        branches: [
          {
            canonicalId: BETA,
            objectType: "evidence",
            path: "evidence/new.md",
            slug: "evidence/new",
          },
        ],
      }),
    );
  });

  it("deletes and restores the same ID, but does not silently restore a merged loser", () => {
    const deleted = deleteCanonicalObject(createAlpha(), {
      canonicalId: ALPHA,
      occurredAt: "2026-07-18T10:01:00.000Z",
    });

    expect(deleted.objects[0]).toMatchObject({
      canonicalId: ALPHA,
      currentPath: null,
      currentSlug: null,
      lifecycle: "tombstone",
      mergedInto: null,
    });
    expect(resolveLocator(deleted, "slug", "decisions/alpha")).toBe(ALPHA);

    const restored = restoreCanonicalObject(deleted, {
      canonicalId: ALPHA,
      path: "decisions/alpha-restored.md",
      slug: "decisions/alpha-restored",
      occurredAt: "2026-07-18T10:02:00.000Z",
    });
    expect(restored.objects[0]).toMatchObject({
      canonicalId: ALPHA,
      currentPath: "decisions/alpha-restored.md",
      currentSlug: "decisions/alpha-restored",
      lifecycle: "active",
      mergedInto: null,
    });

    const withBeta = createCanonicalObject(restored, {
      canonicalId: BETA,
      objectType: "decision",
      path: "decisions/beta.md",
      slug: "decisions/beta",
      occurredAt: "2026-07-18T10:03:00.000Z",
    });
    const merged = mergeCanonicalObjects(withBeta, {
      survivorId: ALPHA,
      loserId: BETA,
      occurredAt: "2026-07-18T10:04:00.000Z",
    });
    expectIdentityError("merged_tombstone_not_restorable", () =>
      restoreCanonicalObject(merged, {
        canonicalId: BETA,
        path: "decisions/beta-again.md",
        slug: "decisions/beta-again",
        occurredAt: "2026-07-18T10:05:00.000Z",
      }),
    );
  });

  it("rejects duplicate active IDs, ambiguous locators, and redirect loops", () => {
    const alpha = createAlpha();
    const alphaObject = alpha.objects[0];
    if (!alphaObject) throw new Error("alpha fixture missing");

    expectIdentityError("duplicate_canonical_id", () =>
      validateCanonicalRegistry({
        objects: [alphaObject, { ...alphaObject }],
        aliases: [],
      }),
    );

    expectIdentityError("locator_conflict", () =>
      createCanonicalObject(alpha, {
        canonicalId: BETA,
        objectType: "decision",
        path: "decisions/alpha.md",
        slug: "decisions/beta",
        occurredAt: "2026-07-18T10:01:00.000Z",
      }),
    );

    const looped: CanonicalRegistry = {
      objects: [
        {
          ...alphaObject,
          currentPath: null,
          currentSlug: null,
          lifecycle: "tombstone",
          mergedInto: BETA,
        },
        {
          ...alphaObject,
          canonicalId: BETA,
          currentPath: null,
          currentSlug: null,
          lifecycle: "tombstone",
          mergedInto: ALPHA,
        },
      ],
      aliases: [
        {
          aliasType: "slug",
          aliasValue: "decisions/loop",
          canonicalId: ALPHA,
          validFrom: "2026-07-18T10:01:00.000Z",
          validTo: null,
          reason: "merge",
        },
      ],
    };
    expectIdentityError("alias_redirect_loop", () => validateCanonicalRegistry(looped));

    expectIdentityError("invalid_canonical_id", () =>
      createCanonicalObject(createEmptyCanonicalRegistry(), {
        canonicalId: "42" as CanonicalId,
        objectType: "decision",
        path: "decisions/numeric.md",
        slug: "decisions/numeric",
        occurredAt: "2026-07-18T10:00:00.000Z",
      }),
    );
  });

  it("keeps multi-merge redirects resolvable without a loop", () => {
    let registry = createAlpha();
    registry = createCanonicalObject(registry, {
      canonicalId: BETA,
      objectType: "decision",
      path: "decisions/beta.md",
      slug: "decisions/beta",
      occurredAt: "2026-07-18T10:01:00.000Z",
    });
    registry = createCanonicalObject(registry, {
      canonicalId: DELTA,
      objectType: "decision",
      path: "decisions/delta.md",
      slug: "decisions/delta",
      occurredAt: "2026-07-18T10:02:00.000Z",
    });
    registry = mergeCanonicalObjects(registry, {
      survivorId: ALPHA,
      loserId: BETA,
      occurredAt: "2026-07-18T10:03:00.000Z",
    });
    registry = mergeCanonicalObjects(registry, {
      survivorId: DELTA,
      loserId: ALPHA,
      occurredAt: "2026-07-18T10:04:00.000Z",
    });

    expect(resolveCanonicalId(registry, BETA)).toBe(DELTA);
    expect(resolveLocator(registry, "slug", "decisions/beta")).toBe(DELTA);
    expect(validateCanonicalRegistry(registry)).toBe(registry);
  });
});
