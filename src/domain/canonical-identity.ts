declare const canonicalIdBrand: unique symbol;

export type CanonicalId = string & { readonly [canonicalIdBrand]: "CanonicalId" };
export type CanonicalLifecycle = "active" | "tombstone";
export type LocatorType = "path" | "slug";
export type AliasReason = "delete" | "merge" | "move" | "rename";

export interface CanonicalObject {
  readonly canonicalId: CanonicalId;
  readonly objectType: string;
  readonly currentPath: string | null;
  readonly currentSlug: string | null;
  readonly lifecycle: CanonicalLifecycle;
  readonly mergedInto: CanonicalId | null;
  readonly derivedFrom: readonly CanonicalId[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CanonicalAlias {
  readonly aliasType: LocatorType;
  readonly aliasValue: string;
  readonly canonicalId: CanonicalId;
  readonly validFrom: string;
  readonly validTo: string | null;
  readonly reason: AliasReason;
}

export interface CanonicalRegistry {
  readonly objects: readonly CanonicalObject[];
  readonly aliases: readonly CanonicalAlias[];
}

export type CanonicalIdentityErrorCode =
  | "alias_redirect_loop"
  | "ambiguous_alias"
  | "duplicate_canonical_id"
  | "inactive_identity"
  | "invalid_canonical_id"
  | "invalid_locator"
  | "invalid_registry"
  | "invalid_timestamp"
  | "locator_conflict"
  | "merged_tombstone_not_restorable"
  | "same_merge_identity"
  | "unknown_canonical_id";

export class CanonicalIdentityError extends Error {
  constructor(
    readonly code: CanonicalIdentityErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CanonicalIdentityError";
  }
}

export interface CreateCanonicalObjectInput {
  readonly canonicalId: CanonicalId;
  readonly objectType: string;
  readonly path: string;
  readonly slug: string;
  readonly occurredAt: string;
}

export interface RenameCanonicalObjectInput {
  readonly canonicalId: CanonicalId;
  readonly newSlug: string;
  readonly occurredAt: string;
}

export interface MoveCanonicalObjectInput {
  readonly canonicalId: CanonicalId;
  readonly newPath: string;
  readonly occurredAt: string;
}

export interface MergeCanonicalObjectsInput {
  readonly survivorId: CanonicalId;
  readonly loserId: CanonicalId;
  readonly occurredAt: string;
}

export interface SplitCanonicalBranch {
  readonly canonicalId: CanonicalId;
  readonly objectType: string;
  readonly path: string;
  readonly slug: string;
}

export interface SplitCanonicalObjectInput {
  readonly sourceId: CanonicalId;
  readonly branches: readonly SplitCanonicalBranch[];
  readonly occurredAt: string;
}

export interface DeleteCanonicalObjectInput {
  readonly canonicalId: CanonicalId;
  readonly occurredAt: string;
}

export interface RestoreCanonicalObjectInput {
  readonly canonicalId: CanonicalId;
  readonly path: string;
  readonly slug: string;
  readonly occurredAt: string;
}

const canonicalIdPattern = /^cnt_[0-9A-HJKMNP-TV-Z]{26}$/;

export function parseCanonicalId(value: string): CanonicalId {
  const canonicalId = value as CanonicalId;
  assertCanonicalId(canonicalId);
  return canonicalId;
}

export function createEmptyCanonicalRegistry(): CanonicalRegistry {
  return { objects: [], aliases: [] };
}

export function createCanonicalObject(
  registry: CanonicalRegistry,
  input: CreateCanonicalObjectInput,
): CanonicalRegistry {
  validateCanonicalRegistry(registry);
  assertCanonicalId(input.canonicalId);
  assertObjectType(input.objectType);
  assertTimestamp(input.occurredAt);
  assertLocator("path", input.path);
  assertLocator("slug", input.slug);
  assertUnusedCanonicalId(registry, input.canonicalId);
  assertLocatorAvailable(registry, "path", input.path, input.canonicalId);
  assertLocatorAvailable(registry, "slug", input.slug, input.canonicalId);

  return validateCanonicalRegistry({
    objects: [
      ...registry.objects,
      {
        canonicalId: input.canonicalId,
        objectType: input.objectType,
        currentPath: input.path,
        currentSlug: input.slug,
        lifecycle: "active",
        mergedInto: null,
        derivedFrom: [],
        createdAt: input.occurredAt,
        updatedAt: input.occurredAt,
      },
    ],
    aliases: registry.aliases,
  });
}

export function renameCanonicalObject(
  registry: CanonicalRegistry,
  input: RenameCanonicalObjectInput,
): CanonicalRegistry {
  validateCanonicalRegistry(registry);
  assertTimestamp(input.occurredAt);
  assertLocator("slug", input.newSlug);
  const object = requireActiveObject(registry, input.canonicalId);
  assertNotEarlier(input.occurredAt, object.updatedAt);
  if (object.currentSlug === input.newSlug) return registry;

  assertLocatorAvailable(registry, "slug", input.newSlug, input.canonicalId);
  const aliases = addAlias(
    registry,
    "slug",
    requireCurrentLocator(object.currentSlug, "slug", object.canonicalId),
    object.canonicalId,
    input.occurredAt,
    "rename",
  );

  return validateCanonicalRegistry({
    objects: replaceObject(registry, {
      ...object,
      currentSlug: input.newSlug,
      updatedAt: input.occurredAt,
    }),
    aliases,
  });
}

export function moveCanonicalObject(
  registry: CanonicalRegistry,
  input: MoveCanonicalObjectInput,
): CanonicalRegistry {
  validateCanonicalRegistry(registry);
  assertTimestamp(input.occurredAt);
  assertLocator("path", input.newPath);
  const object = requireActiveObject(registry, input.canonicalId);
  assertNotEarlier(input.occurredAt, object.updatedAt);
  if (object.currentPath === input.newPath) return registry;

  assertLocatorAvailable(registry, "path", input.newPath, input.canonicalId);
  const aliases = addAlias(
    registry,
    "path",
    requireCurrentLocator(object.currentPath, "path", object.canonicalId),
    object.canonicalId,
    input.occurredAt,
    "move",
  );

  return validateCanonicalRegistry({
    objects: replaceObject(registry, {
      ...object,
      currentPath: input.newPath,
      updatedAt: input.occurredAt,
    }),
    aliases,
  });
}

export function mergeCanonicalObjects(
  registry: CanonicalRegistry,
  input: MergeCanonicalObjectsInput,
): CanonicalRegistry {
  validateCanonicalRegistry(registry);
  assertTimestamp(input.occurredAt);
  if (input.survivorId === input.loserId) {
    throw new CanonicalIdentityError(
      "same_merge_identity",
      "Merge survivor and loser must be different canonical IDs.",
    );
  }

  const survivor = requireActiveObject(registry, input.survivorId);
  const loser = requireActiveObject(registry, input.loserId);
  assertNotEarlier(input.occurredAt, survivor.updatedAt);
  assertNotEarlier(input.occurredAt, loser.updatedAt);

  let aliases = addAlias(
    registry,
    "path",
    requireCurrentLocator(loser.currentPath, "path", loser.canonicalId),
    loser.canonicalId,
    input.occurredAt,
    "merge",
  );
  aliases = addAlias(
    { ...registry, aliases },
    "slug",
    requireCurrentLocator(loser.currentSlug, "slug", loser.canonicalId),
    loser.canonicalId,
    input.occurredAt,
    "merge",
  );

  const mergedLoser: CanonicalObject = {
    ...loser,
    currentPath: null,
    currentSlug: null,
    lifecycle: "tombstone",
    mergedInto: survivor.canonicalId,
    updatedAt: input.occurredAt,
  };
  return validateCanonicalRegistry({
    objects: registry.objects.map((object) => {
      if (object.canonicalId === mergedLoser.canonicalId) return mergedLoser;
      if (object.canonicalId === survivor.canonicalId) {
        return { ...survivor, updatedAt: input.occurredAt };
      }
      return object;
    }),
    aliases,
  });
}

export function splitCanonicalObject(
  registry: CanonicalRegistry,
  input: SplitCanonicalObjectInput,
): CanonicalRegistry {
  validateCanonicalRegistry(registry);
  assertTimestamp(input.occurredAt);
  const source = requireActiveObject(registry, input.sourceId);
  assertNotEarlier(input.occurredAt, source.updatedAt);
  if (input.branches.length === 0) {
    throw new CanonicalIdentityError("invalid_registry", "Split requires at least one new branch.");
  }

  let next = registry;
  for (const branch of input.branches) {
    assertCanonicalId(branch.canonicalId);
    assertObjectType(branch.objectType);
    assertLocator("path", branch.path);
    assertLocator("slug", branch.slug);
    assertUnusedCanonicalId(next, branch.canonicalId);
    assertLocatorAvailable(next, "path", branch.path, branch.canonicalId);
    assertLocatorAvailable(next, "slug", branch.slug, branch.canonicalId);

    next = {
      objects: [
        ...next.objects,
        {
          canonicalId: branch.canonicalId,
          objectType: branch.objectType,
          currentPath: branch.path,
          currentSlug: branch.slug,
          lifecycle: "active",
          mergedInto: null,
          derivedFrom: [source.canonicalId],
          createdAt: input.occurredAt,
          updatedAt: input.occurredAt,
        },
      ],
      aliases: next.aliases,
    };
  }

  return validateCanonicalRegistry(next);
}

export function deleteCanonicalObject(
  registry: CanonicalRegistry,
  input: DeleteCanonicalObjectInput,
): CanonicalRegistry {
  validateCanonicalRegistry(registry);
  assertTimestamp(input.occurredAt);
  const object = requireActiveObject(registry, input.canonicalId);
  assertNotEarlier(input.occurredAt, object.updatedAt);

  let aliases = addAlias(
    registry,
    "path",
    requireCurrentLocator(object.currentPath, "path", object.canonicalId),
    object.canonicalId,
    input.occurredAt,
    "delete",
  );
  aliases = addAlias(
    { ...registry, aliases },
    "slug",
    requireCurrentLocator(object.currentSlug, "slug", object.canonicalId),
    object.canonicalId,
    input.occurredAt,
    "delete",
  );

  return validateCanonicalRegistry({
    objects: replaceObject(registry, {
      ...object,
      currentPath: null,
      currentSlug: null,
      lifecycle: "tombstone",
      mergedInto: null,
      updatedAt: input.occurredAt,
    }),
    aliases,
  });
}

export function restoreCanonicalObject(
  registry: CanonicalRegistry,
  input: RestoreCanonicalObjectInput,
): CanonicalRegistry {
  validateCanonicalRegistry(registry);
  assertTimestamp(input.occurredAt);
  assertLocator("path", input.path);
  assertLocator("slug", input.slug);
  const object = requireObject(registry, input.canonicalId);
  assertNotEarlier(input.occurredAt, object.updatedAt);
  if (object.lifecycle !== "tombstone") {
    throw new CanonicalIdentityError(
      "inactive_identity",
      `Canonical object ${input.canonicalId} is already active.`,
    );
  }
  if (object.mergedInto !== null) {
    throw new CanonicalIdentityError(
      "merged_tombstone_not_restorable",
      `Merged canonical object ${input.canonicalId} requires an explicit merge-reversal event.`,
    );
  }

  assertLocatorAvailable(registry, "path", input.path, input.canonicalId);
  assertLocatorAvailable(registry, "slug", input.slug, input.canonicalId);

  return validateCanonicalRegistry({
    objects: replaceObject(registry, {
      ...object,
      currentPath: input.path,
      currentSlug: input.slug,
      lifecycle: "active",
      mergedInto: null,
      updatedAt: input.occurredAt,
    }),
    aliases: registry.aliases,
  });
}

export function resolveCanonicalId(
  registry: CanonicalRegistry,
  canonicalId: CanonicalId,
): CanonicalId {
  validateCanonicalRegistry(registry);
  return resolveCanonicalIdUnchecked(registry, canonicalId);
}

export function resolveLocator(
  registry: CanonicalRegistry,
  locatorType: LocatorType,
  locatorValue: string,
): CanonicalId | null {
  validateCanonicalRegistry(registry);
  assertLocator(locatorType, locatorValue);

  const current = registry.objects.find(
    (object) =>
      object.lifecycle === "active" &&
      (locatorType === "path"
        ? object.currentPath === locatorValue
        : object.currentSlug === locatorValue),
  );
  if (current) return resolveCanonicalIdUnchecked(registry, current.canonicalId);

  const aliases = registry.aliases.filter(
    (alias) =>
      alias.aliasType === locatorType &&
      alias.aliasValue === locatorValue &&
      alias.validTo === null,
  );
  if (aliases.length === 0) return null;
  if (aliases.length > 1) {
    throw new CanonicalIdentityError(
      "ambiguous_alias",
      `Locator ${locatorType}:${locatorValue} has more than one open alias.`,
    );
  }
  const alias = aliases[0];
  if (!alias) return null;
  return resolveCanonicalIdUnchecked(registry, alias.canonicalId);
}

export function validateCanonicalRegistry(registry: CanonicalRegistry): CanonicalRegistry {
  const byId = new Map<CanonicalId, CanonicalObject>();
  for (const object of registry.objects) {
    assertCanonicalId(object.canonicalId);
    assertObjectType(object.objectType);
    assertTimestamp(object.createdAt);
    assertTimestamp(object.updatedAt);
    assertNotEarlier(object.updatedAt, object.createdAt);
    if (byId.has(object.canonicalId)) {
      throw new CanonicalIdentityError(
        "duplicate_canonical_id",
        `Canonical ID ${object.canonicalId} appears more than once.`,
      );
    }
    byId.set(object.canonicalId, object);

    if (object.lifecycle === "active") {
      if (
        object.currentPath === null ||
        object.currentSlug === null ||
        object.mergedInto !== null
      ) {
        throw new CanonicalIdentityError(
          "invalid_registry",
          `Active canonical object ${object.canonicalId} must have path/slug and no merge redirect.`,
        );
      }
      assertLocator("path", object.currentPath);
      assertLocator("slug", object.currentSlug);
    } else if (
      object.lifecycle !== "tombstone" ||
      object.currentPath !== null ||
      object.currentSlug !== null
    ) {
      throw new CanonicalIdentityError(
        "invalid_registry",
        `Tombstone ${object.canonicalId} must not retain a current path or slug.`,
      );
    }
  }

  for (const object of registry.objects) {
    if (object.mergedInto !== null && !byId.has(object.mergedInto)) {
      throw new CanonicalIdentityError(
        "unknown_canonical_id",
        `Merge target ${object.mergedInto} does not exist.`,
      );
    }
    for (const sourceId of object.derivedFrom) {
      if (sourceId === object.canonicalId || !byId.has(sourceId)) {
        throw new CanonicalIdentityError(
          "invalid_registry",
          `Invalid derived_from reference ${sourceId} on ${object.canonicalId}.`,
        );
      }
    }
    resolveCanonicalIdUnchecked(registry, object.canonicalId);
  }

  validateActiveLocatorUniqueness(registry, "path");
  validateActiveLocatorUniqueness(registry, "slug");

  const openAliasKeys = new Set<string>();
  for (const alias of registry.aliases) {
    assertLocator(alias.aliasType, alias.aliasValue);
    assertTimestamp(alias.validFrom);
    if (alias.validTo !== null) {
      assertTimestamp(alias.validTo);
      assertNotEarlier(alias.validTo, alias.validFrom);
    }
    if (!byId.has(alias.canonicalId)) {
      throw new CanonicalIdentityError(
        "unknown_canonical_id",
        `Alias target ${alias.canonicalId} does not exist.`,
      );
    }
    resolveCanonicalIdUnchecked(registry, alias.canonicalId);

    if (alias.validTo === null) {
      const key = locatorKey(alias.aliasType, alias.aliasValue);
      if (openAliasKeys.has(key)) {
        throw new CanonicalIdentityError(
          "ambiguous_alias",
          `Locator ${alias.aliasType}:${alias.aliasValue} has duplicate open aliases.`,
        );
      }
      openAliasKeys.add(key);

      const current = findActiveByLocator(registry, alias.aliasType, alias.aliasValue);
      if (
        current &&
        resolveCanonicalIdUnchecked(registry, current.canonicalId) !==
          resolveCanonicalIdUnchecked(registry, alias.canonicalId)
      ) {
        throw new CanonicalIdentityError(
          "locator_conflict",
          `Current locator ${key} conflicts with an alias owned by another identity.`,
        );
      }
    }
  }

  return registry;
}

function assertCanonicalId(canonicalId: CanonicalId): void {
  if (!canonicalIdPattern.test(canonicalId)) {
    throw new CanonicalIdentityError(
      "invalid_canonical_id",
      "canonical_id must be an opaque cnt_ prefix followed by a 26-character ULID.",
    );
  }
}

function assertObjectType(objectType: string): void {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(objectType)) {
    throw new CanonicalIdentityError(
      "invalid_registry",
      `Invalid object type: ${objectType || "<empty>"}.`,
    );
  }
}

function assertTimestamp(value: string): void {
  if (!value || !Number.isFinite(Date.parse(value))) {
    throw new CanonicalIdentityError(
      "invalid_timestamp",
      `Invalid timestamp: ${value || "<empty>"}.`,
    );
  }
}

function assertNotEarlier(value: string, floor: string): void {
  if (Date.parse(value) < Date.parse(floor)) {
    throw new CanonicalIdentityError(
      "invalid_timestamp",
      `Timestamp ${value} is earlier than the object's last transition ${floor}.`,
    );
  }
}

function assertLocator(locatorType: LocatorType, value: string): void {
  const invalid =
    value.trim() !== value ||
    value.length === 0 ||
    value.length > 1024 ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
  if (invalid || (locatorType === "path" && !value.endsWith(".md"))) {
    throw new CanonicalIdentityError(
      "invalid_locator",
      `Invalid relative ${locatorType}: ${value || "<empty>"}.`,
    );
  }
}

function assertUnusedCanonicalId(registry: CanonicalRegistry, canonicalId: CanonicalId): void {
  if (registry.objects.some((object) => object.canonicalId === canonicalId)) {
    throw new CanonicalIdentityError(
      "duplicate_canonical_id",
      `Canonical ID ${canonicalId} already exists.`,
    );
  }
}

function assertLocatorAvailable(
  registry: CanonicalRegistry,
  locatorType: LocatorType,
  locatorValue: string,
  ownerId: CanonicalId,
): void {
  const current = findActiveByLocator(registry, locatorType, locatorValue);
  if (current && resolveCanonicalIdUnchecked(registry, current.canonicalId) !== ownerId) {
    throw new CanonicalIdentityError(
      "locator_conflict",
      `Locator ${locatorType}:${locatorValue} is already active.`,
    );
  }

  const aliases = registry.aliases.filter(
    (alias) =>
      alias.aliasType === locatorType &&
      alias.aliasValue === locatorValue &&
      alias.validTo === null,
  );
  for (const alias of aliases) {
    if (resolveCanonicalIdUnchecked(registry, alias.canonicalId) !== ownerId) {
      throw new CanonicalIdentityError(
        "locator_conflict",
        `Locator ${locatorType}:${locatorValue} is reserved by alias history.`,
      );
    }
  }
}

function requireObject(registry: CanonicalRegistry, canonicalId: CanonicalId): CanonicalObject {
  const object = registry.objects.find((candidate) => candidate.canonicalId === canonicalId);
  if (!object) {
    throw new CanonicalIdentityError(
      "unknown_canonical_id",
      `Canonical ID ${canonicalId} does not exist.`,
    );
  }
  return object;
}

function requireActiveObject(
  registry: CanonicalRegistry,
  canonicalId: CanonicalId,
): CanonicalObject {
  const object = requireObject(registry, canonicalId);
  if (object.lifecycle !== "active") {
    throw new CanonicalIdentityError(
      "inactive_identity",
      `Canonical object ${canonicalId} is not active.`,
    );
  }
  return object;
}

function requireCurrentLocator(
  locator: string | null,
  locatorType: LocatorType,
  canonicalId: CanonicalId,
): string {
  if (locator === null) {
    throw new CanonicalIdentityError(
      "invalid_registry",
      `Active canonical object ${canonicalId} is missing its current ${locatorType}.`,
    );
  }
  return locator;
}

function replaceObject(
  registry: CanonicalRegistry,
  replacement: CanonicalObject,
): readonly CanonicalObject[] {
  return registry.objects.map((object) =>
    object.canonicalId === replacement.canonicalId ? replacement : object,
  );
}

function addAlias(
  registry: CanonicalRegistry,
  aliasType: LocatorType,
  aliasValue: string,
  canonicalId: CanonicalId,
  validFrom: string,
  reason: AliasReason,
): readonly CanonicalAlias[] {
  const existing = registry.aliases.find(
    (alias) =>
      alias.aliasType === aliasType && alias.aliasValue === aliasValue && alias.validTo === null,
  );
  if (existing) {
    if (
      resolveCanonicalIdUnchecked(registry, existing.canonicalId) ===
      resolveCanonicalIdUnchecked(registry, canonicalId)
    ) {
      return registry.aliases;
    }
    throw new CanonicalIdentityError(
      "locator_conflict",
      `Alias ${aliasType}:${aliasValue} belongs to another canonical identity.`,
    );
  }
  return [
    ...registry.aliases,
    {
      aliasType,
      aliasValue,
      canonicalId,
      validFrom,
      validTo: null,
      reason,
    },
  ];
}

function resolveCanonicalIdUnchecked(
  registry: CanonicalRegistry,
  canonicalId: CanonicalId,
): CanonicalId {
  const visited = new Set<CanonicalId>();
  let current = canonicalId;
  while (true) {
    if (visited.has(current)) {
      throw new CanonicalIdentityError(
        "alias_redirect_loop",
        `Canonical redirect loop detected at ${current}.`,
      );
    }
    visited.add(current);
    const object = registry.objects.find((candidate) => candidate.canonicalId === current);
    if (!object) {
      throw new CanonicalIdentityError(
        "unknown_canonical_id",
        `Canonical ID ${current} does not exist.`,
      );
    }
    if (object.mergedInto === null) return object.canonicalId;
    current = object.mergedInto;
  }
}

function validateActiveLocatorUniqueness(
  registry: CanonicalRegistry,
  locatorType: LocatorType,
): void {
  const owners = new Map<string, CanonicalId>();
  for (const object of registry.objects) {
    if (object.lifecycle !== "active") continue;
    const locator = locatorType === "path" ? object.currentPath : object.currentSlug;
    if (locator === null) continue;
    const existing = owners.get(locator);
    if (existing) {
      throw new CanonicalIdentityError(
        "locator_conflict",
        `Active ${locatorType} ${locator} belongs to both ${existing} and ${object.canonicalId}.`,
      );
    }
    owners.set(locator, object.canonicalId);
  }
}

function findActiveByLocator(
  registry: CanonicalRegistry,
  locatorType: LocatorType,
  locatorValue: string,
): CanonicalObject | undefined {
  return registry.objects.find(
    (object) =>
      object.lifecycle === "active" &&
      (locatorType === "path"
        ? object.currentPath === locatorValue
        : object.currentSlug === locatorValue),
  );
}

function locatorKey(locatorType: LocatorType, locatorValue: string): string {
  return `${locatorType}\u0000${locatorValue}`;
}
