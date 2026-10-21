import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { artifactSealContext } from "../local-console/artifacts.ts";
import { BRIDGE_SEALED_FIELDS } from "../local-console/store.ts";
import { type ContentSeal, isSealedFile, isSealedValue, userOfSourceKey } from "./content-seal.ts";
import { shredFile } from "./key-store.ts";
import { scanForNeedles } from "./surface-scan.ts";

/**
 * Migration of the pre-sealing (plaintext) store to the sealed store (spec 7.4, r1 P1-5 / r2 P1-4).
 * The append-only tables cannot be rewritten in place, so a NEW store is built beside the old one:
 *
 *   build   brain.v2.sqlite + state.v2/   logical copy, ids/order/hashes preserved, content encrypted
 *   verify  counts, every sealed column and file decrypts to the original plaintext hash,
 *           integrity checks, and no plaintext of the old store appears in the new tree
 *   switch  state -> state.old-plaintext, state.v2 -> state          (service stopped, hard paused)
 *   destroy old tree, internal backups, exports, config rollback copies: overwritten and removed,
 *           then the surviving filesystem is scanned for plaintext of the old store
 *
 * After `switch` there is no way back to plaintext; that is the point (the erase guarantee holds
 * from this moment on).
 */
export class MigrationError extends Error {
  constructor(
    readonly code:
      | "migration_source_active"
      | "migration_not_paused"
      | "migration_unexpected_entry"
      | "migration_unattributable"
      | "migration_count_mismatch"
      | "migration_content_mismatch"
      | "migration_integrity"
      | "migration_plaintext_found"
      | "migration_target_exists"
      | "migration_order"
      | "migration_unsupported_schema",
    readonly detail?: string,
  ) {
    super(code);
  }
}
const KNOWN_ENTRIES = new Set([
  "brain.sqlite",
  "brain.sqlite-wal",
  "brain.sqlite-shm",
  "sources",
  "artifacts",
  "receipts",
  "logs",
  "config",
  "backups",
  "provider-work",
  "curator-work",
  "intake",
  ".instance-lock",
]);
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const METADATA_OUTPUT = /^(?:art_)?[a-f0-9]{64}$/;
const DIRECTORIES = [
  "sources",
  "artifacts",
  "receipts",
  "logs",
  "config",
  "backups",
  "provider-work",
  "curator-work",
  "intake",
];

export interface MigrationOptions {
  /** The live (stopped) runtime root, e.g. /var/lib/osborn-brain/state. */
  fromRoot: string;
  /** The tree being built, e.g. /var/lib/osborn-brain/state.v2. */
  toRoot: string;
  /** The path the new tree will have after the switch (snapshot paths are rewritten to it). */
  finalRoot: string;
  seal: ContentSeal;
}
export interface BuildReport {
  tables: Record<string, number>;
  sealed: Record<string, number>;
  files: { sources: number; artifacts: number; orphans: number };
  users: string[];
}
const DB_NAME = "brain.v2.sqlite";

function mkdirPrivate(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}
function writeFileDurable(file: string, bytes: Uint8Array, mode = 0o600) {
  mkdirPrivate(path.dirname(file));
  writeFileSync(file, bytes, { mode, flag: "wx" });
  const fd = openSync(file, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function rebase(file: string, from: string, to: string) {
  if (!file.startsWith(`${from}/`)) throw new MigrationError("migration_unexpected_entry", "path");
  return path.join(to, file.slice(from.length + 1));
}
function copyTreeVerbatim(from: string, to: string) {
  mkdirPrivate(to);
  for (const name of readdirSync(from)) {
    const source = path.join(from, name);
    const info = lstatSync(source);
    if (info.isDirectory()) copyTreeVerbatim(source, path.join(to, name));
    else if (info.isFile()) writeFileDurable(path.join(to, name), readFileSync(source));
    else throw new MigrationError("migration_unexpected_entry", name);
  }
}

/** The sealed owner of a row: the pa-machine user a version's source key names, or null. */
function ownersByVersion(old: Database) {
  const owners = new Map<string, string | null>();
  for (const row of old
    .query<{ version_id: string; source_key: string }, []>(
      "SELECT v.version_id, d.source_key FROM versions v JOIN documents d USING(canonical_id)",
    )
    .all())
    owners.set(row.version_id, userOfSourceKey(row.source_key));
  const jobs = new Map<string, string | null>();
  for (const row of old
    .query<{ job_id: string; version_id: string }, []>("SELECT job_id, version_id FROM jobs")
    .all())
    jobs.set(row.job_id, owners.get(row.version_id) ?? null);
  return { owners, jobs };
}
/** job id -> user for the machine journal's own records (publications written before user_id existed). */
function journalJobUsers(old: Database) {
  const map = new Map<string, string>();
  for (const row of old
    .query<{ event_json: string }, []>(
      "SELECT event_json FROM events WHERE json_extract(event_json,'$.aggregate_type')='pa_bridge' AND json_extract(event_json,'$.payload.decision')='cloud_machine_source'",
    )
    .all()) {
    const record = JSON.parse(row.event_json).payload.record;
    if (typeof record?.job_id === "string" && typeof record?.job?.user_id === "string")
      map.set(record.job_id, record.job.user_id);
  }
  return map;
}

export function assertSourceStopped(fromRoot: string) {
  if (existsSync(path.join(fromRoot, ".instance-lock")))
    throw new MigrationError("migration_source_active");
  const old = new Database(path.join(fromRoot, "brain.sqlite"), { readonly: true });
  try {
    const paused = old
      .query<{ pause_intent: number }, []>("SELECT pause_intent FROM control WHERE singleton = 1")
      .get();
    if (paused?.pause_intent !== 1) throw new MigrationError("migration_not_paused");
  } finally {
    old.close();
  }
}

export function buildSealedStore(options: MigrationOptions): BuildReport {
  const { fromRoot, toRoot, finalRoot, seal } = options;
  if (existsSync(toRoot)) throw new MigrationError("migration_target_exists");
  for (const name of readdirSync(fromRoot))
    if (!KNOWN_ENTRIES.has(name)) throw new MigrationError("migration_unexpected_entry", name);
  assertSourceStopped(fromRoot);
  mkdirPrivate(toRoot);
  const old = new Database(path.join(fromRoot, "brain.sqlite"), { readonly: true });
  const next = new Database(path.join(toRoot, DB_NAME), {
    create: true,
    readwrite: true,
    strict: true,
  });
  const report: BuildReport = {
    tables: {},
    sealed: {},
    files: { sources: 0, artifacts: 0, orphans: 0 },
    users: [],
  };
  const users = new Set<string>();
  const count = (name: string) => {
    report.sealed[name] = (report.sealed[name] ?? 0) + 1;
  };
  try {
    const application = old.query<{ application_id: number }, []>("PRAGMA application_id").get();
    const version = old.query<{ user_version: number }, []>("PRAGMA user_version").get();
    if (application?.application_id !== 1329744972 || ![3, 4].includes(version?.user_version ?? 0))
      throw new MigrationError("migration_unsupported_schema");
    const schema = old
      .query<{ type: string; name: string; sql: string | null }, []>(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY rowid",
      )
      .all();
    next.run("PRAGMA foreign_keys = OFF");
    next.run("PRAGMA journal_mode = WAL");
    next.run("PRAGMA synchronous = FULL");
    const { owners, jobs } = ownersByVersion(old);
    const journalUsers = journalJobUsers(old);
    const owner = (user: string | null | undefined) => {
      if (user) users.add(user);
      return user ?? null;
    };
    const sealOrKeep = (table: string, rowId: string, user: string | null, value: string) => {
      if (!user) return value;
      count(table);
      return seal.seal({ table, row_id: rowId }, user, value);
    };
    next.transaction(() => {
      for (const row of schema.filter((r) => r.type === "table")) next.run(row.sql as string);
      const tables = schema.filter((r) => r.type === "table").map((r) => r.name);
      for (const table of tables) {
        const rows = old
          .query<Record<string, unknown>, []>(`SELECT * FROM "${table}" ORDER BY rowid`)
          .all();
        report.tables[table] = rows.length;
        if (!rows.length) continue;
        const columns = Object.keys(rows[0] as object);
        const insert = next.prepare(
          `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
        );
        for (const original of rows) {
          const row: Record<string, unknown> = { ...original };
          if (table === "versions") {
            const snapshot = JSON.parse(String(row.snapshot_json));
            snapshot.raw_path = rebase(
              String(snapshot.raw_path),
              path.join(fromRoot, "sources"),
              path.join(finalRoot, "sources"),
            );
            const user = owner(userOfSourceKey(String(snapshot.source_key)));
            row.snapshot_json = sealOrKeep(
              "versions.snapshot_json",
              String(row.version_id),
              user,
              JSON.stringify(snapshot),
            );
          } else if (table === "receipts") {
            const user = owner(jobs.get(String(row.job_id)));
            row.output = sealOrKeep(
              "receipts.output",
              String(row.receipt_id),
              user,
              String(row.output),
            );
            row.raw_receipt = sealOrKeep(
              "receipts.raw_receipt",
              String(row.receipt_id),
              user,
              String(row.raw_receipt),
            );
          } else if (table === "results") {
            const user = owner(jobs.get(String(row.job_id)));
            if (!METADATA_OUTPUT.test(String(row.output)))
              row.output = sealOrKeep(
                "results.output",
                String(row.job_id),
                user,
                String(row.output),
              );
          } else if (table === "budget_settlements") {
            const attempt = old
              .query<{ job_id: string }, [string]>(
                "SELECT job_id FROM attempts WHERE attempt_id = ?",
              )
              .get(String(row.attempt_id));
            const user = owner(jobs.get(attempt?.job_id ?? ""));
            row.raw_receipt = sealOrKeep(
              "budget_settlements.raw_receipt",
              String(row.attempt_id),
              user,
              String(row.raw_receipt),
            );
          } else if (table === "events") {
            const event = JSON.parse(String(row.event_json));
            const payload = event.payload;
            if (event.aggregate_type === "pa_bridge" && BRIDGE_SEALED_FIELDS[payload?.decision]) {
              const kind = String(payload.decision);
              const record = { ...payload.record };
              for (const field of BRIDGE_SEALED_FIELDS[kind] ?? []) {
                if (record[field] === undefined || record[field] === null) continue;
                const user =
                  record.user_id ?? journalUsers.get(String(record.job_id ?? "")) ?? null;
                if (!user)
                  throw new MigrationError(
                    "migration_unattributable",
                    `${kind}:${event.aggregate_id}`,
                  );
                owner(user);
                count(`events:${kind}:${field}`);
                record[field] = seal.seal(
                  { table: `events:${kind}:${field}`, row_id: String(event.aggregate_id) },
                  user,
                  JSON.stringify(record[field]),
                );
              }
              payload.record = record;
              row.event_json = JSON.stringify(event);
            }
          }
          insert.run(...columns.map((c) => row[c] as never));
        }
        insert.finalize();
      }
      // Indexes and triggers last: the append-only guards must not block the copy itself.
      for (const row of schema.filter((r) => r.type === "index")) next.run(row.sql as string);
      for (const row of schema.filter((r) => r.type === "trigger")) next.run(row.sql as string);
    })();
    next.run(`PRAGMA application_id = ${application.application_id}`);
    next.run(`PRAGMA user_version = ${version?.user_version}`);
    const violations = next.query("PRAGMA foreign_key_check").all();
    if (violations.length) throw new MigrationError("migration_integrity", "foreign_key_check");
    next.run("PRAGMA wal_checkpoint(TRUNCATE)");
    // Leave a plain rollback-journal image: no sidecars to carry through the directory rename.
    next.run("PRAGMA journal_mode = DELETE");

    // ---- files ------------------------------------------------------------------------------
    const registered = new Set<string>();
    for (const row of old
      .query<{ version_id: string; snapshot_json: string }, []>(
        "SELECT version_id, snapshot_json FROM versions",
      )
      .all()) {
      const snapshot = JSON.parse(row.snapshot_json);
      const user = userOfSourceKey(String(snapshot.source_key));
      const directory = path.dirname(String(snapshot.raw_path));
      registered.add(path.basename(path.dirname(directory)));
      const raw = readFileSync(snapshot.raw_path);
      if (sha(raw) !== snapshot.raw_sha256)
        throw new MigrationError("migration_content_mismatch", "raw");
      const target = rebase(
        directory,
        path.join(fromRoot, "sources"),
        path.join(toRoot, "sources"),
      );
      const rewritten = {
        ...snapshot,
        raw_path: rebase(
          snapshot.raw_path,
          path.join(fromRoot, "sources"),
          path.join(finalRoot, "sources"),
        ),
      };
      writeFileDurable(
        path.join(target, "raw"),
        user
          ? seal.sealFile({ table: "file:snapshot_raw", row_id: snapshot.raw_sha256 }, user, raw)
          : raw,
      );
      writeFileDurable(path.join(target, "manifest.json"), Buffer.from(JSON.stringify(rewritten)));
      if (user) count("file:snapshot_raw");
      report.files.sources += 1;
    }
    const sourcesRoot = path.join(fromRoot, "sources");
    report.files.orphans += existsSync(sourcesRoot)
      ? readdirSync(sourcesRoot).filter((name) => !registered.has(name)).length
      : 0;
    mkdirPrivate(path.join(toRoot, "sources"));
    const versionOwner = (versionId: string) => owners.get(versionId) ?? null;
    const artifactsRoot = path.join(fromRoot, "artifacts");
    if (existsSync(artifactsRoot)) {
      for (const name of readdirSync(artifactsRoot)) {
        if (!/^art_[a-f0-9]{64}$/.test(name)) {
          report.files.orphans += 1;
          continue;
        }
        const payload = readFileSync(path.join(artifactsRoot, name, "artifact.json"));
        const manifest = readFileSync(path.join(artifactsRoot, name, "manifest.json"));
        const artifact = JSON.parse(payload.toString("utf8"));
        const user = versionOwner(String(artifact.version_id));
        writeFileDurable(
          path.join(toRoot, "artifacts", name, "artifact.json"),
          user ? seal.sealFile(artifactSealContext(name), user, payload) : payload,
        );
        writeFileDurable(path.join(toRoot, "artifacts", name, "manifest.json"), manifest);
        if (user) {
          owner(user);
          count("file:artifact");
        }
        report.files.artifacts += 1;
      }
    }
    mkdirPrivate(path.join(toRoot, "artifacts"));
    // Operational directories: config verbatim, everything else starts empty.
    for (const name of DIRECTORIES) {
      if (name === "sources" || name === "artifacts") continue;
      const source = path.join(fromRoot, name);
      if (["config", "logs"].includes(name) && existsSync(source))
        copyTreeVerbatim(source, path.join(toRoot, name));
      else mkdirPrivate(path.join(toRoot, name));
    }
    report.users = [...users].sort();
    return report;
  } finally {
    old.close();
    next.close();
  }
}

/** Independent re-read of the new store against the old one. Throws on the first difference. */
export function verifySealedStore(options: MigrationOptions): {
  ok: true;
  checked: Record<string, number>;
} {
  const { fromRoot, toRoot, finalRoot, seal } = options;
  const old = new Database(path.join(fromRoot, "brain.sqlite"), { readonly: true });
  const next = new Database(path.join(toRoot, DB_NAME), { readonly: true });
  const checked: Record<string, number> = {};
  try {
    if (JSON.stringify(next.query("PRAGMA integrity_check").all()) !== '[{"integrity_check":"ok"}]')
      throw new MigrationError("migration_integrity", "integrity_check");
    if (next.query("PRAGMA foreign_key_check").all().length)
      throw new MigrationError("migration_integrity", "foreign_key_check");
    const tables = old
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all()
      .map((r) => r.name);
    for (const table of tables) {
      const a = old.query<{ n: number }, []>(`SELECT count(*) AS n FROM "${table}"`).get()?.n;
      const b = next.query<{ n: number }, []>(`SELECT count(*) AS n FROM "${table}"`).get()?.n;
      if (a !== b) throw new MigrationError("migration_count_mismatch", table);
      checked[table] = a ?? 0;
    }
    const open = (table: string, rowId: string, value: string) =>
      isSealedValue(value) ? seal.open({ table, row_id: rowId }, value) : value;
    const same = (what: string, a: unknown, b: unknown) => {
      if (a !== b) throw new MigrationError("migration_content_mismatch", what);
    };
    // Version snapshots: identical but for the rebased path.
    const newVersions = new Map(
      next
        .query<{ version_id: string; snapshot_json: string }, []>(
          "SELECT version_id, snapshot_json FROM versions",
        )
        .all()
        .map((r) => [r.version_id, r.snapshot_json]),
    );
    for (const row of old
      .query<{ version_id: string; snapshot_json: string }, []>(
        "SELECT version_id, snapshot_json FROM versions",
      )
      .all()) {
      const was = JSON.parse(row.snapshot_json);
      const now = JSON.parse(
        open("versions.snapshot_json", row.version_id, String(newVersions.get(row.version_id))),
      );
      same(
        `snapshot ${row.version_id}`,
        JSON.stringify({
          ...was,
          raw_path: rebase(
            was.raw_path,
            path.join(fromRoot, "sources"),
            path.join(finalRoot, "sources"),
          ),
        }),
        JSON.stringify(now),
      );
      const rawNew = path.join(
        toRoot,
        "sources",
        path.relative(path.join(fromRoot, "sources"), path.dirname(was.raw_path)),
        "raw",
      );
      const stored = readFileSync(rawNew);
      const plain = isSealedFile(stored)
        ? seal.openFile({ table: "file:snapshot_raw", row_id: was.raw_sha256 }, stored)
        : stored;
      same(`raw ${row.version_id}`, sha(plain), was.raw_sha256);
    }
    for (const [table, column, key, id] of [
      ["receipts", "output", "receipt_id", "receipts.output"],
      ["receipts", "raw_receipt", "receipt_id", "receipts.raw_receipt"],
      ["results", "output", "job_id", "results.output"],
      ["budget_settlements", "raw_receipt", "attempt_id", "budget_settlements.raw_receipt"],
    ] as const) {
      const was = old
        .query<Record<string, string>, []>(`SELECT ${key}, ${column} FROM ${table} ORDER BY rowid`)
        .all();
      const now = next
        .query<Record<string, string>, []>(`SELECT ${key}, ${column} FROM ${table} ORDER BY rowid`)
        .all();
      for (let i = 0; i < was.length; i++) {
        same(`${table}.${column} key`, was[i]?.[key], now[i]?.[key]);
        same(
          `${table}.${column} ${was[i]?.[key]}`,
          now[i] && open(id, String(now[i]?.[key]), String(now[i]?.[column])),
          was[i]?.[column],
        );
      }
    }
    // Events in order: identical but for sealed bridge fields.
    const wasEvents = old
      .query<{ offset: number; event_json: string }, []>(
        "SELECT offset, event_json FROM events ORDER BY offset",
      )
      .all();
    const nowEvents = next
      .query<{ offset: number; event_json: string }, []>(
        "SELECT offset, event_json FROM events ORDER BY offset",
      )
      .all();
    for (let i = 0; i < wasEvents.length; i++) {
      const a = JSON.parse(String(wasEvents[i]?.event_json));
      const b = JSON.parse(String(nowEvents[i]?.event_json));
      same(`event ${i} offset`, wasEvents[i]?.offset, nowEvents[i]?.offset);
      const kind = a.payload?.decision;
      if (a.aggregate_type === "pa_bridge" && BRIDGE_SEALED_FIELDS[kind]) {
        for (const field of BRIDGE_SEALED_FIELDS[kind] ?? []) {
          const sealedValue = b.payload.record[field];
          if (a.payload.record[field] === undefined || a.payload.record[field] === null) continue;
          if (!isSealedValue(sealedValue))
            throw new MigrationError("migration_content_mismatch", `event ${i} unsealed`);
          same(
            `event ${i} ${field}`,
            seal.open(
              { table: `events:${kind}:${field}`, row_id: String(b.aggregate_id) },
              sealedValue,
            ),
            JSON.stringify(a.payload.record[field]),
          );
          b.payload.record[field] = a.payload.record[field];
        }
      }
      same(`event ${i}`, JSON.stringify(a), JSON.stringify(b));
    }
    // Artifacts.
    const artifactsRoot = path.join(fromRoot, "artifacts");
    if (existsSync(artifactsRoot))
      for (const name of readdirSync(artifactsRoot).filter((n) => /^art_[a-f0-9]{64}$/.test(n))) {
        const was = readFileSync(path.join(artifactsRoot, name, "artifact.json"));
        const stored = readFileSync(path.join(toRoot, "artifacts", name, "artifact.json"));
        const plain = isSealedFile(stored)
          ? seal.openFile(artifactSealContext(name), stored)
          : stored;
        same(`artifact ${name}`, sha(plain), sha(was));
        same(
          `artifact manifest ${name}`,
          readFileSync(path.join(toRoot, "artifacts", name, "manifest.json")).toString(),
          readFileSync(path.join(artifactsRoot, name, "manifest.json")).toString(),
        );
        checked.artifacts = (checked.artifacts ?? 0) + 1;
      }
    // No plaintext of the old store may exist in the new tree.
    const needles = plaintextNeedles(fromRoot);
    const hits = scanForNeedles([toRoot], needles);
    if (hits.length) throw new MigrationError("migration_plaintext_found", hits[0]?.file);
    checked.needles = needles.length;
    return { ok: true, checked };
  } finally {
    old.close();
    next.close();
  }
}

/** Searchable fragments of the old plaintext: long strings of every content column and source file. */
export function plaintextNeedles(root: string): string[] {
  const needles = new Set<string>();
  const strings = (value: unknown, out: string[], depth = 0) => {
    if (depth > 6) return;
    if (typeof value === "string") {
      // Prose only: ids, hashes and paths are metadata that legitimately stay in the clear.
      if (value.length >= 40 && !/^[A-Za-z0-9_:./=+-]+$/.test(value)) out.push(value);
    } else if (Array.isArray(value)) for (const v of value) strings(v, out, depth + 1);
    else if (value && typeof value === "object")
      for (const v of Object.values(value)) strings(v, out, depth + 1);
  };
  const windows = (text: string, limit = 3) => {
    const chars = [...text];
    for (const at of [0, Math.floor(chars.length / 2), Math.max(0, chars.length - 40)].slice(
      0,
      limit,
    )) {
      const piece = chars.slice(at, at + 40).join("");
      if (piece.trim().length >= 24) needles.add(piece);
    }
  };
  const old = new Database(path.join(root, "brain.sqlite"), { readonly: true });
  try {
    for (const row of old
      .query<{ snapshot_json: string }, []>("SELECT snapshot_json FROM versions")
      .all()) {
      const snapshot = JSON.parse(row.snapshot_json);
      if (!userOfSourceKey(snapshot.source_key)) continue;
      try {
        // The recorded path names the tree as it was; the same tree may have moved since.
        const parts = String(snapshot.raw_path).split("/").slice(-4);
        windows(readFileSync(path.join(root, ...parts)).toString("utf8"));
      } catch {}
    }
    for (const table of ["receipts", "results"] as const)
      for (const row of old.query<{ output: string }, []>(`SELECT output FROM ${table}`).all()) {
        if (METADATA_OUTPUT.test(row.output)) continue;
        try {
          const found: string[] = [];
          strings(JSON.parse(row.output), found);
          for (const text of found.slice(0, 4)) windows(text, 1);
        } catch {}
      }
  } finally {
    old.close();
  }
  return [...needles];
}

export type MigrationPhase =
  | "building"
  | "built"
  | "verified"
  | "switching"
  | "switched"
  | "destroying"
  | "destroyed";
export interface MigrationJournal {
  phase: MigrationPhase;
  at: string;
}
export function writeJournal(file: string, phase: MigrationPhase) {
  writeFileSync(file, JSON.stringify({ phase, at: new Date().toISOString() }), { mode: 0o600 });
}
export function readJournal(file: string): MigrationPhase | null {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as MigrationJournal;
    return value.phase;
  } catch {
    return null;
  }
}
/** A step may only run from the phases that precede it (resuming the same phase is allowed). */
export function requirePhase(file: string, allowed: MigrationPhase[]) {
  const phase = readJournal(file);
  if (!phase || !allowed.includes(phase))
    throw new MigrationError("migration_order", phase ?? "none");
}

/** Moves the plaintext tree aside and the sealed tree into place (service stopped, hard paused). */
/**
 * Three renames, each safe to repeat: the staged database takes its live name, the plaintext tree
 * moves aside, the sealed tree moves into place. The state is read from the filesystem, so a run that
 * stopped between any two renames continues from there instead of needing manual repair.
 */
export function switchStores(options: { fromRoot: string; toRoot: string; asideRoot: string }) {
  const { fromRoot, toRoot, asideRoot } = options;
  const live = existsSync(fromRoot);
  const staged = existsSync(toRoot);
  const aside = existsSync(asideRoot);
  if (live && aside && !staged) return; // finished earlier
  if (!staged) throw new MigrationError("migration_order");
  const stagedDb = path.join(toRoot, DB_NAME);
  if (existsSync(stagedDb)) {
    // A fresh run (or one stopped before the first rename): the plaintext tree must be idle.
    if (aside) throw new MigrationError("migration_target_exists");
    assertSourceStopped(fromRoot);
    renameSync(stagedDb, path.join(toRoot, "brain.sqlite"));
    for (const suffix of ["-wal", "-shm"])
      if (existsSync(path.join(toRoot, `${DB_NAME}${suffix}`)))
        renameSync(
          path.join(toRoot, `${DB_NAME}${suffix}`),
          path.join(toRoot, `brain.sqlite${suffix}`),
        );
  } else if (!existsSync(path.join(toRoot, "brain.sqlite"))) {
    throw new MigrationError("migration_order");
  }
  if (!existsSync(asideRoot) && existsSync(fromRoot)) renameSync(fromRoot, asideRoot);
  if (!existsSync(fromRoot)) renameSync(toRoot, fromRoot);
}

/** Overwrite + unlink every file under a path (best effort on copy-on-write media), then remove directories. */
export function destroyTree(target: string): number {
  if (!existsSync(target) && !lstatExists(target)) return 0;
  const info = lstatSync(target);
  if (info.isDirectory()) {
    chmodSync(target, 0o700);
    let destroyed = 0;
    for (const name of readdirSync(target)) destroyed += destroyTree(path.join(target, name));
    rmdirSync(target);
    return destroyed;
  }
  if (info.isFile()) {
    shredFile(target);
    return 1;
  }
  rmSync(target, { force: true });
  return 1;
}
function lstatExists(target: string) {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}
export interface DestroyReport {
  destroyed: number;
  needles: number;
  survivors_scanned: string[];
}
/**
 * Destroys the plaintext artefacts and proves they are gone: fragments of the old plaintext are
 * derived first (in memory only), then the tree and every extra path (internal backups, exports,
 * rollback copies) are shredded, then the survivors are scanned.
 */
export function destroyPlaintext(options: {
  asideRoot: string;
  alsoDestroy: string[];
  scanRoots: string[];
  /**
   * Resume state: the search fragments (short windows of the old plaintext) are written here, 0600,
   * before the first deletion and shredded after a clean scan. If the command stops half way, the
   * rerun still has the material to finish cleaning and to verify the survivors.
   */
  needleFile?: string;
}): DestroyReport {
  let needles: string[];
  if (options.needleFile && existsSync(options.needleFile)) {
    needles = JSON.parse(readFileSync(options.needleFile, "utf8")) as string[];
  } else {
    needles = existsSync(path.join(options.asideRoot, "brain.sqlite"))
      ? plaintextNeedles(options.asideRoot)
      : [];
    if (options.needleFile)
      writeFileSync(options.needleFile, JSON.stringify(needles), { mode: 0o600 });
  }
  let destroyed = 0;
  for (const target of [options.asideRoot, ...options.alsoDestroy])
    destroyed += destroyTree(target);
  const hits = scanForNeedles(options.scanRoots, needles);
  if (hits.length) throw new MigrationError("migration_plaintext_found", hits[0]?.file);
  if (options.needleFile) shredFile(options.needleFile);
  return { destroyed, needles: needles.length, survivors_scanned: options.scanRoots };
}
