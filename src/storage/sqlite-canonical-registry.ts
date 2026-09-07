import { Database } from "bun:sqlite";
import path from "node:path";
import {
  checksumCanonicalRegistry,
  normalizeCanonicalRegistry,
  projectCanonicalRegistry,
} from "../domain/canonical-events.ts";
import {
  type AliasReason,
  type CanonicalAlias,
  type CanonicalLifecycle,
  type CanonicalObject,
  type CanonicalRegistry,
  createEmptyCanonicalRegistry,
  parseCanonicalId,
  validateCanonicalRegistry,
} from "../domain/canonical-identity.ts";
import type { EventLedger, LedgerEvent, Sha256Checksum } from "../domain/event-ledger.ts";

export interface SQLiteCanonicalRegistryOptions {
  readonly path: string;
  readonly readBatchSize?: number;
}

export interface CanonicalProjectionCheckpoint {
  readonly projection_version: 1;
  readonly last_offset: number;
  readonly event_count: number;
  readonly registry_checksum: Sha256Checksum;
}

export type CanonicalRegistryProjectionErrorCode =
  | "invalid_database_path"
  | "invalid_ledger_stream"
  | "invalid_projection_state"
  | "unsupported_schema_version";

export class CanonicalRegistryProjectionError extends Error {
  constructor(
    readonly code: CanonicalRegistryProjectionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CanonicalRegistryProjectionError";
  }
}

interface CanonicalObjectRow {
  readonly canonical_id: string;
  readonly object_type: string;
  readonly current_path: string | null;
  readonly current_slug: string | null;
  readonly lifecycle: string;
  readonly merged_into: string | null;
  readonly derived_from_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface CanonicalAliasRow {
  readonly alias_type: string;
  readonly alias_value: string;
  readonly canonical_id: string;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly reason: string;
}

interface CheckpointRow {
  readonly projection_version: number;
  readonly last_offset: number;
  readonly event_count: number;
  readonly registry_checksum: string;
}

interface VersionRow {
  readonly user_version: number;
}

const schemaVersion = 1;
const defaultReadBatchSize = 1_000;
const checksumPattern = /^sha256:[0-9a-f]{64}$/;

export class SQLiteCanonicalRegistryProjection {
  readonly #database: Database;
  readonly #readBatchSize: number;

  constructor(options: SQLiteCanonicalRegistryOptions) {
    assertDatabasePath(options.path);
    const readBatchSize = options.readBatchSize ?? defaultReadBatchSize;
    if (!Number.isSafeInteger(readBatchSize) || readBatchSize < 1 || readBatchSize > 10_000) {
      throw new CanonicalRegistryProjectionError(
        "invalid_projection_state",
        "readBatchSize must be an integer between 1 and 10000.",
      );
    }
    this.#database = new Database(options.path, {
      create: true,
      readwrite: true,
      safeIntegers: false,
      strict: true,
    });
    this.#readBatchSize = readBatchSize;
    this.#configureAndMigrate();
  }

  async rebuild(ledger: EventLedger): Promise<CanonicalProjectionCheckpoint> {
    const head = await ledger.getHead();
    if (
      !Number.isSafeInteger(head.event_count) ||
      !Number.isSafeInteger(head.last_offset) ||
      head.event_count < 0 ||
      head.last_offset < 0 ||
      head.event_count !== head.last_offset
    ) {
      throw new CanonicalRegistryProjectionError(
        "invalid_ledger_stream",
        "Registry rebuild requires a continuous ledger whose event count equals its last offset.",
      );
    }

    const events = await this.#readLedgerSnapshot(ledger, head.last_offset);
    const registry = projectCanonicalRegistry(events);
    const checkpoint: CanonicalProjectionCheckpoint = {
      projection_version: 1,
      last_offset: head.last_offset,
      event_count: events.length,
      registry_checksum: checksumCanonicalRegistry(registry),
    };
    this.#replaceProjection(registry, checkpoint);
    return checkpoint;
  }

  readRegistry(): CanonicalRegistry {
    const objects = this.#database
      .query<CanonicalObjectRow, []>(
        `SELECT canonical_id, object_type, current_path, current_slug, lifecycle,
                merged_into, derived_from_json, created_at, updated_at
         FROM canonical_objects
         ORDER BY canonical_id ASC`,
      )
      .all()
      .map(objectFromRow);
    const aliases = this.#database
      .query<CanonicalAliasRow, []>(
        `SELECT alias_type, alias_value, canonical_id, valid_from, valid_to, reason
         FROM canonical_aliases
         ORDER BY alias_type, alias_value, valid_from, canonical_id`,
      )
      .all()
      .map(aliasFromRow);
    const registry = normalizeCanonicalRegistry(validateCanonicalRegistry({ objects, aliases }));
    const checkpoint = this.readCheckpoint();
    if (!checkpoint && (registry.objects.length > 0 || registry.aliases.length > 0)) {
      throw new CanonicalRegistryProjectionError(
        "invalid_projection_state",
        "Canonical registry rows exist without a projection checkpoint.",
      );
    }
    if (checkpoint && checksumCanonicalRegistry(registry) !== checkpoint.registry_checksum) {
      throw new CanonicalRegistryProjectionError(
        "invalid_projection_state",
        "Canonical registry checksum does not match its projection checkpoint.",
      );
    }
    return registry;
  }

  readCheckpoint(): CanonicalProjectionCheckpoint | null {
    const row = this.#database
      .query<CheckpointRow, []>(
        `SELECT projection_version, last_offset, event_count, registry_checksum
         FROM canonical_projection_state WHERE singleton = 1`,
      )
      .get();
    if (!row) return null;
    if (
      row.projection_version !== 1 ||
      !Number.isSafeInteger(row.last_offset) ||
      !Number.isSafeInteger(row.event_count) ||
      row.last_offset < 0 ||
      row.event_count < 0 ||
      row.event_count !== row.last_offset ||
      !checksumPattern.test(row.registry_checksum)
    ) {
      throw new CanonicalRegistryProjectionError(
        "invalid_projection_state",
        "Canonical projection checkpoint is invalid.",
      );
    }
    return {
      projection_version: 1,
      last_offset: row.last_offset,
      event_count: row.event_count,
      registry_checksum: row.registry_checksum as Sha256Checksum,
    };
  }

  close(): void {
    this.#database.close(true);
  }

  async #readLedgerSnapshot(ledger: EventLedger, lastOffset: number): Promise<LedgerEvent[]> {
    const events: LedgerEvent[] = [];
    let afterOffset = 0;
    while (afterOffset < lastOffset) {
      const remaining = lastOffset - afterOffset;
      const batch = await ledger.readAfter(afterOffset, Math.min(this.#readBatchSize, remaining));
      if (batch.length === 0) {
        throw new CanonicalRegistryProjectionError(
          "invalid_ledger_stream",
          `Ledger ended before expected offset ${afterOffset + 1}.`,
        );
      }
      for (const event of batch) {
        const expectedOffset = events.length + 1;
        if (event.offset !== expectedOffset || event.offset > lastOffset) {
          throw new CanonicalRegistryProjectionError(
            "invalid_ledger_stream",
            `Expected ledger offset ${expectedOffset}, received ${event.offset}.`,
          );
        }
        events.push(event);
      }
      afterOffset = events.at(-1)?.offset ?? afterOffset;
    }
    if (events.length !== lastOffset) {
      throw new CanonicalRegistryProjectionError(
        "invalid_ledger_stream",
        `Expected ${lastOffset} events, received ${events.length}.`,
      );
    }
    return events;
  }

  #replaceProjection(registry: CanonicalRegistry, checkpoint: CanonicalProjectionCheckpoint): void {
    const replaceImmediate = this.#database.transaction(() => {
      this.#database.run("DELETE FROM canonical_aliases");
      this.#database.run("DELETE FROM canonical_objects");
      this.#database.run("DELETE FROM canonical_projection_state");

      for (const object of registry.objects) {
        this.#database.run(
          `INSERT INTO canonical_objects (
             canonical_id, object_type, current_path, current_slug, lifecycle,
             merged_into, derived_from_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            object.canonicalId,
            object.objectType,
            object.currentPath,
            object.currentSlug,
            object.lifecycle,
            object.mergedInto,
            JSON.stringify(object.derivedFrom),
            object.createdAt,
            object.updatedAt,
          ],
        );
      }
      for (const alias of registry.aliases) {
        this.#database.run(
          `INSERT INTO canonical_aliases (
             alias_type, alias_value, canonical_id, valid_from, valid_to, reason
           ) VALUES (?, ?, ?, ?, ?, ?)`,
          [
            alias.aliasType,
            alias.aliasValue,
            alias.canonicalId,
            alias.validFrom,
            alias.validTo,
            alias.reason,
          ],
        );
      }
      this.#database.run(
        `INSERT INTO canonical_projection_state (
           singleton, projection_version, last_offset, event_count, registry_checksum
         ) VALUES (1, ?, ?, ?, ?)`,
        [
          checkpoint.projection_version,
          checkpoint.last_offset,
          checkpoint.event_count,
          checkpoint.registry_checksum,
        ],
      );
    });
    replaceImmediate.immediate();
  }

  #configureAndMigrate(): void {
    this.#database.run("PRAGMA foreign_keys = ON");
    this.#database.run("PRAGMA busy_timeout = 5000");
    this.#database.run("PRAGMA synchronous = FULL");
    if (this.#database.filename !== ":memory:") {
      this.#database.run("PRAGMA journal_mode = WAL");
    }

    const version =
      this.#database.query<VersionRow, []>("PRAGMA user_version").get()?.user_version ?? 0;
    if (version > schemaVersion) {
      throw new CanonicalRegistryProjectionError(
        "unsupported_schema_version",
        `Registry schema ${version} is newer than supported schema ${schemaVersion}.`,
      );
    }
    if (version < schemaVersion) {
      const migrate = this.#database.transaction(() => {
        this.#database.run(`
          CREATE TABLE canonical_objects (
            canonical_id TEXT PRIMARY KEY,
            object_type TEXT NOT NULL,
            current_path TEXT,
            current_slug TEXT,
            lifecycle TEXT NOT NULL CHECK (lifecycle IN ('active', 'tombstone')),
            merged_into TEXT,
            derived_from_json TEXT NOT NULL
              CHECK (json_valid(derived_from_json) AND json_type(derived_from_json) = 'array'),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            CHECK (
              (lifecycle = 'active' AND current_path IS NOT NULL
                AND current_slug IS NOT NULL AND merged_into IS NULL)
              OR
              (lifecycle = 'tombstone' AND current_path IS NULL AND current_slug IS NULL)
            ),
            CHECK (merged_into IS NULL OR merged_into != canonical_id),
            FOREIGN KEY (merged_into) REFERENCES canonical_objects(canonical_id)
              DEFERRABLE INITIALLY DEFERRED
          ) STRICT
        `);
        this.#database.run(`
          CREATE TABLE canonical_aliases (
            alias_type TEXT NOT NULL CHECK (alias_type IN ('path', 'slug')),
            alias_value TEXT NOT NULL,
            canonical_id TEXT NOT NULL,
            valid_from TEXT NOT NULL,
            valid_to TEXT,
            reason TEXT NOT NULL CHECK (reason IN ('delete', 'merge', 'move', 'rename')),
            PRIMARY KEY (alias_type, alias_value, valid_from),
            FOREIGN KEY (canonical_id) REFERENCES canonical_objects(canonical_id)
              DEFERRABLE INITIALLY DEFERRED
          ) STRICT
        `);
        this.#database.run(`
          CREATE UNIQUE INDEX canonical_objects_active_path
          ON canonical_objects(current_path) WHERE lifecycle = 'active'
        `);
        this.#database.run(`
          CREATE UNIQUE INDEX canonical_objects_active_slug
          ON canonical_objects(current_slug) WHERE lifecycle = 'active'
        `);
        this.#database.run(`
          CREATE UNIQUE INDEX canonical_aliases_open_locator
          ON canonical_aliases(alias_type, alias_value) WHERE valid_to IS NULL
        `);
        this.#database.run(`
          CREATE TABLE canonical_projection_state (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            projection_version INTEGER NOT NULL CHECK (projection_version = 1),
            last_offset INTEGER NOT NULL CHECK (last_offset >= 0),
            event_count INTEGER NOT NULL CHECK (event_count >= 0),
            registry_checksum TEXT NOT NULL CHECK (length(registry_checksum) = 71)
          ) STRICT
        `);
        this.#database.run(`
          CREATE TRIGGER canonical_objects_reject_redirect_cycle_insert
          BEFORE INSERT ON canonical_objects
          WHEN NEW.merged_into IS NOT NULL
          BEGIN
            WITH RECURSIVE redirect(canonical_id, merged_into) AS (
              SELECT canonical_id, merged_into FROM canonical_objects
              WHERE canonical_id = NEW.merged_into
              UNION ALL
              SELECT object.canonical_id, object.merged_into
              FROM canonical_objects AS object
              JOIN redirect ON object.canonical_id = redirect.merged_into
              WHERE redirect.merged_into IS NOT NULL
            )
            SELECT RAISE(ABORT, 'canonical redirect cycle')
            WHERE EXISTS (
              SELECT 1 FROM redirect
              WHERE canonical_id = NEW.canonical_id OR merged_into = NEW.canonical_id
            );
          END
        `);
        this.#database.run(`
          CREATE TRIGGER canonical_objects_reject_redirect_cycle_update
          BEFORE UPDATE OF merged_into ON canonical_objects
          WHEN NEW.merged_into IS NOT NULL
          BEGIN
            WITH RECURSIVE redirect(canonical_id, merged_into) AS (
              SELECT canonical_id, merged_into FROM canonical_objects
              WHERE canonical_id = NEW.merged_into
              UNION ALL
              SELECT object.canonical_id, object.merged_into
              FROM canonical_objects AS object
              JOIN redirect ON object.canonical_id = redirect.merged_into
              WHERE redirect.merged_into IS NOT NULL
            )
            SELECT RAISE(ABORT, 'canonical redirect cycle')
            WHERE EXISTS (
              SELECT 1 FROM redirect
              WHERE canonical_id = NEW.canonical_id OR merged_into = NEW.canonical_id
            );
          END
        `);
        this.#database.run(`PRAGMA user_version = ${schemaVersion}`);
      });
      migrate.immediate();
    }
  }
}

function objectFromRow(row: CanonicalObjectRow): CanonicalObject {
  let derivedFrom: unknown;
  try {
    derivedFrom = JSON.parse(row.derived_from_json);
  } catch {
    throw new CanonicalRegistryProjectionError(
      "invalid_projection_state",
      `Invalid derived_from JSON for ${row.canonical_id}.`,
    );
  }
  if (!Array.isArray(derivedFrom) || !derivedFrom.every((value) => typeof value === "string")) {
    throw new CanonicalRegistryProjectionError(
      "invalid_projection_state",
      `Invalid derived_from values for ${row.canonical_id}.`,
    );
  }
  return {
    canonicalId: parseCanonicalId(row.canonical_id),
    objectType: row.object_type,
    currentPath: row.current_path,
    currentSlug: row.current_slug,
    lifecycle: row.lifecycle as CanonicalLifecycle,
    mergedInto: row.merged_into === null ? null : parseCanonicalId(row.merged_into),
    derivedFrom: derivedFrom.map(parseCanonicalId),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function aliasFromRow(row: CanonicalAliasRow): CanonicalAlias {
  return {
    aliasType: row.alias_type as CanonicalAlias["aliasType"],
    aliasValue: row.alias_value,
    canonicalId: parseCanonicalId(row.canonical_id),
    validFrom: row.valid_from,
    validTo: row.valid_to,
    reason: row.reason as AliasReason,
  };
}

function assertDatabasePath(databasePath: string): void {
  if (
    databasePath !== ":memory:" &&
    (!path.isAbsolute(databasePath) || path.parse(databasePath).root === databasePath)
  ) {
    throw new CanonicalRegistryProjectionError(
      "invalid_database_path",
      "SQLite registry path must be :memory: or an absolute non-root file path.",
    );
  }
}

export function emptyCanonicalProjectionChecksum(): Sha256Checksum {
  return checksumCanonicalRegistry(createEmptyCanonicalRegistry());
}
