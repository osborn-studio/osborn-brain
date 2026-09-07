import {
  type CanonicalId,
  type CanonicalRegistry,
  createCanonicalObject,
  createEmptyCanonicalRegistry,
  deleteCanonicalObject,
  mergeCanonicalObjects,
  moveCanonicalObject,
  parseCanonicalId,
  renameCanonicalObject,
  restoreCanonicalObject,
  splitCanonicalObject,
  validateCanonicalRegistry,
} from "./canonical-identity.ts";
import {
  type JsonObject,
  type JsonValue,
  type LedgerEvent,
  type Sha256Checksum,
  validateLedgerEvent,
} from "./event-ledger.ts";

const canonicalEventTypes = new Set([
  "canonical.created",
  "canonical.renamed",
  "canonical.moved",
  "canonical.merged",
  "canonical.split",
  "canonical.deleted",
  "canonical.restored",
]);

export type CanonicalEventProjectionErrorCode =
  | "aggregate_mismatch"
  | "invalid_aggregate_type"
  | "invalid_event_order"
  | "invalid_payload"
  | "prior_locator_mismatch";

export class CanonicalEventProjectionError extends Error {
  constructor(
    readonly code: CanonicalEventProjectionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CanonicalEventProjectionError";
  }
}

export function applyCanonicalLifecycleEvent(
  registry: CanonicalRegistry,
  event: LedgerEvent,
): CanonicalRegistry {
  if (!canonicalEventTypes.has(event.event_type)) return registry;
  if (event.aggregate_type !== "canonical") {
    throw new CanonicalEventProjectionError(
      "invalid_aggregate_type",
      `${event.event_type} requires aggregate_type canonical.`,
    );
  }

  switch (event.event_type) {
    case "canonical.created": {
      const payload = requirePayload(event.payload, [
        "canonical_id",
        "object_type",
        "path",
        "slug",
      ]);
      const canonicalId = requireAggregateId(event, payload.canonical_id);
      return createCanonicalObject(registry, {
        canonicalId,
        objectType: requireString(payload, "object_type"),
        path: requireString(payload, "path"),
        slug: requireString(payload, "slug"),
        occurredAt: event.occurred_at,
      });
    }
    case "canonical.renamed": {
      const payload = requirePayload(event.payload, ["canonical_id", "new_slug"], ["old_slug"]);
      const canonicalId = requireAggregateId(event, payload.canonical_id);
      assertPriorLocator(registry, canonicalId, "slug", optionalString(payload, "old_slug"));
      return renameCanonicalObject(registry, {
        canonicalId,
        newSlug: requireString(payload, "new_slug"),
        occurredAt: event.occurred_at,
      });
    }
    case "canonical.moved": {
      const payload = requirePayload(event.payload, ["canonical_id", "new_path"], ["old_path"]);
      const canonicalId = requireAggregateId(event, payload.canonical_id);
      assertPriorLocator(registry, canonicalId, "path", optionalString(payload, "old_path"));
      return moveCanonicalObject(registry, {
        canonicalId,
        newPath: requireString(payload, "new_path"),
        occurredAt: event.occurred_at,
      });
    }
    case "canonical.merged": {
      const payload = requirePayload(event.payload, ["survivor_id", "loser_id"]);
      const survivorId = requireAggregateId(event, payload.survivor_id);
      return mergeCanonicalObjects(registry, {
        survivorId,
        loserId: parsePayloadCanonicalId(payload, "loser_id"),
        occurredAt: event.occurred_at,
      });
    }
    case "canonical.split": {
      const payload = requirePayload(event.payload, ["source_id", "branches"]);
      const sourceId = requireAggregateId(event, payload.source_id);
      const branches = payload.branches;
      if (!Array.isArray(branches)) {
        throw invalidPayload("branches must be an array.");
      }
      return splitCanonicalObject(registry, {
        sourceId,
        occurredAt: event.occurred_at,
        branches: branches.map((branch, index) => {
          const value = requireJsonObject(branch, `branches[${index}]`);
          const parsed = requirePayload(value, ["canonical_id", "object_type", "path", "slug"]);
          return {
            canonicalId: parsePayloadCanonicalId(parsed, "canonical_id"),
            objectType: requireString(parsed, "object_type"),
            path: requireString(parsed, "path"),
            slug: requireString(parsed, "slug"),
          };
        }),
      });
    }
    case "canonical.deleted": {
      const payload = requirePayload(event.payload, ["canonical_id"], ["reason"]);
      const canonicalId = requireAggregateId(event, payload.canonical_id);
      if (payload.reason !== undefined) requireString(payload, "reason");
      return deleteCanonicalObject(registry, {
        canonicalId,
        occurredAt: event.occurred_at,
      });
    }
    case "canonical.restored": {
      const payload = requirePayload(event.payload, ["canonical_id", "path", "slug"]);
      const canonicalId = requireAggregateId(event, payload.canonical_id);
      return restoreCanonicalObject(registry, {
        canonicalId,
        path: requireString(payload, "path"),
        slug: requireString(payload, "slug"),
        occurredAt: event.occurred_at,
      });
    }
    default:
      return registry;
  }
}

export function projectCanonicalRegistry(events: readonly LedgerEvent[]): CanonicalRegistry {
  let registry = createEmptyCanonicalRegistry();
  for (const [index, candidate] of events.entries()) {
    const event = validateLedgerEvent(candidate);
    const expectedOffset = index + 1;
    if (event.offset !== expectedOffset) {
      throw new CanonicalEventProjectionError(
        "invalid_event_order",
        `Expected canonical projection event offset ${expectedOffset}, received ${event.offset}.`,
      );
    }
    registry = applyCanonicalLifecycleEvent(registry, event);
  }
  return normalizeCanonicalRegistry(validateCanonicalRegistry(registry));
}

export function normalizeCanonicalRegistry(registry: CanonicalRegistry): CanonicalRegistry {
  validateCanonicalRegistry(registry);
  return {
    objects: [...registry.objects]
      .map((object) => ({ ...object, derivedFrom: [...object.derivedFrom].sort() }))
      .sort((left, right) => compareText(left.canonicalId, right.canonicalId)),
    aliases: [...registry.aliases].sort((left, right) =>
      compareText(
        [left.aliasType, left.aliasValue, left.validFrom, left.canonicalId].join("\u0000"),
        [right.aliasType, right.aliasValue, right.validFrom, right.canonicalId].join("\u0000"),
      ),
    ),
  };
}

export function checksumCanonicalRegistry(registry: CanonicalRegistry): Sha256Checksum {
  const normalized = normalizeCanonicalRegistry(registry);
  const serializable = {
    objects: normalized.objects.map((object) => ({
      canonical_id: object.canonicalId,
      object_type: object.objectType,
      current_path: object.currentPath,
      current_slug: object.currentSlug,
      lifecycle: object.lifecycle,
      merged_into: object.mergedInto,
      derived_from: object.derivedFrom,
      created_at: object.createdAt,
      updated_at: object.updatedAt,
    })),
    aliases: normalized.aliases.map((alias) => ({
      alias_type: alias.aliasType,
      alias_value: alias.aliasValue,
      canonical_id: alias.canonicalId,
      valid_from: alias.validFrom,
      valid_to: alias.validTo,
      reason: alias.reason,
    })),
  };
  const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify(serializable)).digest("hex");
  return `sha256:${digest}`;
}

function requirePayload(
  payload: JsonObject,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): JsonObject {
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  const unknown = Object.keys(payload).filter((key) => !allowed.has(key));
  const missing = requiredKeys.filter((key) => !(key in payload));
  if (unknown.length > 0 || missing.length > 0) {
    throw invalidPayload(
      `payload keys mismatch; missing=[${missing.join(",")}], unknown=[${unknown.join(",")}].`,
    );
  }
  return payload;
}

function requireAggregateId(event: LedgerEvent, value: JsonValue | undefined): CanonicalId {
  const payloadId = parseCanonicalId(requireStringValue(value, "canonical identity"));
  const aggregateId = parseCanonicalId(event.aggregate_id);
  if (payloadId !== aggregateId) {
    throw new CanonicalEventProjectionError(
      "aggregate_mismatch",
      `Event aggregate_id ${aggregateId} does not match payload identity ${payloadId}.`,
    );
  }
  return aggregateId;
}

function parsePayloadCanonicalId(payload: JsonObject, key: string): CanonicalId {
  return parseCanonicalId(requireString(payload, key));
}

function requireString(payload: JsonObject, key: string): string {
  return requireStringValue(payload[key], key);
}

function requireStringValue(value: JsonValue | undefined, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidPayload(`${label} must be a non-empty string.`);
  }
  return value;
}

function optionalString(payload: JsonObject, key: string): string | undefined {
  const value = payload[key];
  return value === undefined ? undefined : requireStringValue(value, key);
}

function requireJsonObject(value: JsonValue, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalidPayload(`${label} must be an object.`);
  }
  return value as JsonObject;
}

function assertPriorLocator(
  registry: CanonicalRegistry,
  canonicalId: CanonicalId,
  locatorType: "path" | "slug",
  expected: string | undefined,
): void {
  if (expected === undefined) return;
  const object = registry.objects.find((candidate) => candidate.canonicalId === canonicalId);
  const actual = locatorType === "path" ? object?.currentPath : object?.currentSlug;
  if (actual !== expected) {
    throw new CanonicalEventProjectionError(
      "prior_locator_mismatch",
      `Expected prior ${locatorType} ${expected}, found ${actual ?? "<missing>"}.`,
    );
  }
}

function invalidPayload(message: string): CanonicalEventProjectionError {
  return new CanonicalEventProjectionError("invalid_payload", message);
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
