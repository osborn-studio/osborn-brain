import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { machineDigest } from "../cloud-machine/projection.ts";
import { UUID } from "../cloud-machine/transport.ts";
import type { BrainArtifact } from "../local-console/artifacts.ts";
import { privateDirectory, safeRuntimePath } from "../local-console/instance-lock.ts";
import type { ContentPolicy } from "../security/provider-policy.ts";
import {
  type ReviewInput,
  reviewShadow,
  ShadowNotDispatchedError,
  type ShadowTransport,
  validateInput,
} from "./jev.ts";
import { preparePaJevGrant } from "./pa-grant.ts";
import {
  boundEvidence,
  type PaQueueBinding,
  type PaQueueOptions,
  readPaBinding,
  resolvePaBinding,
} from "./pa-queue-binding.ts";

export interface ShadowGrant {
  provider: "typesafe";
  purpose: "evidence_shadow";
  expires_at: string;
  allowed_raw_sha256: string[];
  enabled: boolean;
}
export interface ShadowArticle {
  artifact: BrainArtifact;
  document: string;
  policy: ContentPolicy;
}
export interface ShadowSink {
  enqueue(article: ShadowArticle): void;
}
interface Row {
  id: string;
  raw_hash: string;
  payload: string;
  state: string;
  reserved: number;
  binding: string;
  binding_hash: string;
}
export interface QueueOptions {
  root: string;
  maxCalls: number;
  grant: () => unknown;
  apiKey: () => string;
  canDispatch?: () => boolean;
  fetch?: typeof fetch;
  transport?: ShadowTransport;
  pa?: PaQueueOptions;
}
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
/** A separate, non-authoritative queue. Never writes the article DB or publication state. */
export class ShadowQueue implements ShadowSink {
  readonly #db: Database;
  readonly #options: QueueOptions;
  #query(sql: string) {
    return this.#db.query(
      sql.replaceAll("shadow_jobs", this.#options.pa ? "shadow_pa_jobs" : "shadow_jobs"),
    );
  }
  #active: Promise<void> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #stopped = false;
  #errors = 0;
  #skipped = 0;
  constructor(options: QueueOptions) {
    if (
      !Number.isSafeInteger(options.maxCalls) ||
      options.maxCalls < 1 ||
      options.maxCalls > 1000 ||
      !path.isAbsolute(options.root)
    )
      throw new Error("invalid_shadow_config");
    if (
      options.pa &&
      (!UUID.test(options.pa.owner) ||
        typeof options.pa.resolve !== "function" ||
        typeof options.pa.assertRecoveryReady !== "function")
    )
      throw new Error("invalid_shadow_pa_config");
    if (options.transport && (!options.pa || options.fetch))
      throw new Error("invalid_shadow_relay_config");
    this.#options = { ...options, ...(options.pa ? { pa: { ...options.pa } } : {}) };
    // Inspect existing ancestors before creation; do not adopt symlink paths.
    safeRuntimePath(options.root, true);
    mkdirSync(options.root, { recursive: true, mode: 0o700 });
    privateDirectory(options.root);
    for (const suffix of ["", "-wal", "-shm"]) {
      const file = path.join(options.root, `queue.sqlite${suffix}`);
      safeRuntimePath(file, true);
      if (existsSync(file)) {
        safeRuntimePath(file);
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.mode & 0o077) throw new Error("unsafe_shadow_database");
      }
    }
    const file = path.join(options.root, "queue.sqlite");
    this.#db = new Database(file, { create: true });
    chmodSync(file, 0o600);
    this.#db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS shadow_jobs (id TEXT PRIMARY KEY, raw_hash TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, reserved INTEGER NOT NULL DEFAULT 0, receipt TEXT, error TEXT)",
    );
    try {
      this.#db
        .transaction(() => {
          if (options.pa)
            this.#db.exec(
              "CREATE TABLE IF NOT EXISTS shadow_pa_jobs (id TEXT PRIMARY KEY,raw_hash TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL,reserved INTEGER NOT NULL DEFAULT 0,receipt TEXT,error TEXT)",
            );
          const table = options.pa ? "shadow_pa_jobs" : "shadow_jobs";
          const columns = this.#db.query(`PRAGMA table_info(${table})`).all() as {
            name: string;
          }[];
          for (const name of ["binding", "binding_hash"])
            if (!columns.some((c) => c.name === name))
              this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT NOT NULL DEFAULT ''`);
          this.#db.exec(
            "CREATE TABLE IF NOT EXISTS shadow_mode (singleton INTEGER PRIMARY KEY CHECK(singleton=1), identity TEXT NOT NULL)",
          );
          const expected = options.pa ? `pa:${options.pa.owner}` : "local";
          const mode = this.#db
            .query("SELECT identity FROM shadow_mode WHERE singleton=1")
            .get() as { identity: string } | null;
          const count = this.#db.query("SELECT count(*) AS n FROM shadow_jobs").get() as {
            n: number;
          };
          if ((mode && mode.identity !== expected) || (!mode && count.n && options.pa))
            throw new Error("shadow_queue_mode_mismatch");
          this.#db.query("INSERT OR IGNORE INTO shadow_mode VALUES (1,?)").run(expected);
        })
        .immediate();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }
  #grantedHashes(): Set<string> {
    try {
      const g = this.#options.grant() as ShadowGrant;
      if (
        g?.enabled === true &&
        g.provider === "typesafe" &&
        g.purpose === "evidence_shadow" &&
        typeof g.expires_at === "string" &&
        Date.parse(g.expires_at) > Date.now() &&
        Array.isArray(g.allowed_raw_sha256) &&
        g.allowed_raw_sha256.length <= 2000 &&
        g.allowed_raw_sha256.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))
      )
        return new Set(g.allowed_raw_sha256);
    } catch {
      /* Unreadable grants deny. */
    }
    return new Set();
  }
  #allowed(raw: string) {
    return this.#grantedHashes().has(raw);
  }
  #preflight(): string {
    const key = this.#options.apiKey();
    if (typeof key !== "string" || !/^[\x21-\x7e]{1,512}$/.test(key))
      throw new Error("invalid_shadow_credential");
    const receipts = path.join(this.#options.root, "receipts");
    safeRuntimePath(receipts, true);
    mkdirSync(receipts, { mode: 0o700, recursive: true });
    privateDirectory(receipts);
    return key;
  }
  #sweepRevoked() {
    const hashes = this.#grantedHashes();
    this.#db
      .transaction(() => {
        const rows = this.#query(
          "SELECT DISTINCT raw_hash FROM shadow_jobs WHERE state='pending'",
        ).all() as { raw_hash: string }[];
        for (const row of rows)
          if (!hashes.has(row.raw_hash))
            this.#query(
              "UPDATE shadow_jobs SET state='blocked',payload='',binding='',error='grant_denied' WHERE state='pending' AND raw_hash=?",
            ).run(row.raw_hash);
      })
      .immediate();
  }
  enqueue(article: ShadowArticle) {
    try {
      if (this.#options.pa) throw new Error("shadow_pa_binding_required");
      this.#enqueue(article);
    } catch (error) {
      this.#errors++;
      throw error;
    }
  }
  /** Development API: caller supplies IDs; trusted resolver supplies committed source/artifact. */
  enqueuePa(jobId: string, artifactId: string, grantId: string) {
    try {
      const pa = this.#options.pa;
      if (!pa || !UUID.test(grantId)) throw new Error("invalid_shadow_pa_config");
      const e = boundEvidence(pa, jobId, artifactId);
      this.#enqueue(
        { artifact: e.artifact, document: e.inputs[0]?.document ?? "", policy: e.policy },
        {
          owner: pa.owner,
          jobId,
          grantId,
          artifactId,
          sourceDigest: e.sourceDigest,
          artifactDigest: e.artifactDigest,
          part: 0,
        },
      );
    } catch (error) {
      this.#errors++;
      throw error;
    }
  }
  #enqueue({ artifact, document, policy }: ShadowArticle, binding?: PaQueueBinding) {
    if (!this.#allowed(artifact.raw_sha256)) {
      this.#skipped++;
      return;
    }
    // Raw snapshots have no independent redaction proof. Only explicitly cloud-allowed material.
    if (
      policy?.provider_policy !== "cloud_allowed" ||
      !["public", "internal"].includes(policy.sensitivity)
    ) {
      this.#skipped++;
      return;
    }
    const claims = artifact.curator_result.claims.filter(
      (c) => c.epistemic_type === "source_claim",
    );
    if (!claims.length) return;
    if (claims.length > 128) throw new Error("shadow_claim_limit");
    const rows: { id: string; input: ReviewInput; binding: string; bindingHash: string }[] = [];
    for (let i = 0; i < claims.length; i += 8) {
      const input: ReviewInput = {
        document,
        primaryModel:
          artifact.provider_envelope.actual_models.length === 1
            ? (artifact.provider_envelope.actual_models[0] ?? "unknown")
            : "unknown",
        claims: claims
          .slice(i, i + 8)
          .map((c, j) => ({ id: `claim-${i + j}`, text: c.claim, primaryVerdict: null })),
      };
      validateInput(input);
      const b = binding ? { ...binding, part: i / 8 } : null;
      rows.push({
        id: b
          ? machineDigest({
              owner: b.owner,
              jobId: b.jobId,
              part: b.part,
            })
          : digest({ artifact: artifact.artifact_id, part: i / 8, input }),
        input,
        binding: b ? JSON.stringify(b) : "",
        bindingHash: b ? machineDigest(b) : "",
      });
    }
    this.#db
      .transaction(() => {
        const spent = this.#query(
          "SELECT coalesce(sum(reserved),0) AS n FROM shadow_jobs",
        ).get() as { n: number };
        if (spent.n >= this.#options.maxCalls) {
          this.#skipped++;
          return;
        }
        const count = this.#query("SELECT count(*) AS n FROM shadow_jobs").get() as {
          n: number;
        };
        if (count.n + rows.length > 10_000) throw new Error("shadow_queue_limit");
        for (const row of rows) {
          const previous = this.#query("SELECT binding_hash FROM shadow_jobs WHERE id=?").get(
            row.id,
          ) as { binding_hash: string } | null;
          if (previous && previous.binding_hash !== row.bindingHash)
            throw new Error("shadow_binding_conflict");
          this.#query(
            "INSERT OR IGNORE INTO shadow_jobs (id,raw_hash,payload,state,binding,binding_hash) VALUES (?,?,?,'pending',?,?)",
          ).run(
            row.id,
            artifact.raw_sha256,
            JSON.stringify(row.input),
            row.binding,
            row.bindingHash,
          );
        }
      })
      .immediate();
  }
  view() {
    return {
      errors: this.#errors,
      skippedEnqueueAttempts: this.#skipped,
      counts: this.#query("SELECT state,count(*) AS count FROM shadow_jobs GROUP BY state").all(),
      reservations: (
        this.#query("SELECT coalesce(sum(reserved),0) AS n FROM shadow_jobs").get() as {
          n: number;
        }
      ).n,
    };
  }
  runNext(): Promise<void> {
    if (this.#active) return this.#active;
    if (this.#stopped) return Promise.resolve();
    this.#active = this.#run()
      .catch(() => {
        this.#errors++;
      })
      .finally(() => {
        this.#active = undefined;
      });
    return this.#active;
  }
  async #run() {
    this.#sweepRevoked();
    if (this.#options.canDispatch && !this.#options.canDispatch()) return;
    this.#options.pa?.assertRecoveryReady();
    const key = this.#preflight();
    const row = this.#db
      .transaction(() => {
        const active = this.#query(
          "SELECT count(*) AS n FROM shadow_jobs WHERE state='running'",
        ).get() as { n: number };
        const spent = this.#query(
          "SELECT coalesce(sum(reserved),0) AS n FROM shadow_jobs",
        ).get() as { n: number };
        if (active.n || spent.n >= this.#options.maxCalls) return null;
        const candidate = this.#query(
          "SELECT * FROM shadow_jobs WHERE state='pending' ORDER BY rowid LIMIT 1",
        ).get() as Row | null;
        if (!candidate) return null;
        if (!this.#allowed(candidate.raw_hash)) {
          this.#query(
            "UPDATE shadow_jobs SET state='blocked',payload='',binding='',error='grant_denied' WHERE id=? AND state='pending'",
          ).run(candidate.id);
          return null;
        }
        this.#query(
          "UPDATE shadow_jobs SET state='running',reserved=1 WHERE id=? AND state='pending'",
        ).run(candidate.id);
        return candidate;
      })
      .immediate();
    if (!row) return;
    try {
      const input: unknown = JSON.parse(row.payload);
      validateInput(input);
      if (this.#options.pa && !/^[a-f0-9]{64}$/.test(row.binding_hash))
        throw new ShadowNotDispatchedError("Invalid binding receipt directory");
      const receiptsDirectory = path.join(
        this.#options.root,
        "receipts",
        ...(this.#options.pa ? [row.binding_hash] : []),
      );
      safeRuntimePath(receiptsDirectory, true);
      const result = await reviewShadow(input, {
        enabled: true,
        apiKey: key,
        receiptsDirectory,
        ...(this.#options.transport ? { transport: this.#options.transport } : {}),
        ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
        ...(this.#options.pa
          ? {
              beforeDispatch: async (actual: ReviewInput) => {
                const pa = this.#options.pa;
                if (!pa) throw new Error("shadow_pa_binding_required");
                const b = readPaBinding(JSON.parse(row.binding));
                if (
                  machineDigest(b) !== row.binding_hash ||
                  row.id !==
                    machineDigest({
                      owner: b.owner,
                      jobId: b.jobId,
                      part: b.part,
                    })
                )
                  throw new Error("shadow_binding_conflict");
                const source = resolvePaBinding(pa, b, actual);
                if (source.pins.body_hash !== row.raw_hash)
                  throw new Error("shadow_evidence_mismatch");
                return preparePaJevGrant({
                  source,
                  owner: pa.owner,
                  grantId: b.grantId,
                  assertLive: () => {
                    pa.assertRecoveryReady();
                    if (
                      this.#stopped ||
                      (this.#options.canDispatch && !this.#options.canDispatch())
                    )
                      throw new Error("shadow_paused");
                  },
                  ...(pa.request ? { request: pa.request } : {}),
                })(actual);
              },
            }
          : {}),
        onDispatch: () => {
          if (
            !this.#allowed(row.raw_hash) ||
            (this.#options.canDispatch && !this.#options.canDispatch())
          )
            throw new Error("shadow_grant_denied");
        },
      });
      if (result.status === "disabled") throw new Error("unexpected_disabled");
      this.#query(
        "UPDATE shadow_jobs SET state=?,payload='',binding='',receipt=?,error=? WHERE id=? AND state='running'",
      ).run(
        result.status,
        JSON.stringify(result),
        result.status === "failed" ? result.error : null,
        row.id,
      );
    } catch (error) {
      if (error instanceof ShadowNotDispatchedError) {
        this.#query(
          "UPDATE shadow_jobs SET state='blocked',reserved=0,payload='',binding='',error='not_dispatched' WHERE id=? AND state='running'",
        ).run(row.id);
        return;
      }
      // Reservation is never refunded or automatically re-leased after an uncertain call.
      this.#query(
        "UPDATE shadow_jobs SET error='manual_review_required' WHERE id=? AND state='running'",
      ).run(row.id);
    }
  }
  start() {
    if (this.#timer || this.#stopped) return;
    this.#preflight();
    this.#timer = setInterval(() => {
      void this.runNext();
    }, 1000);
    this.#timer.unref();
    void this.runNext();
  }
  async stop() {
    this.#stopped = true;
    clearInterval(this.#timer);
    await this.#active;
  }
  close() {
    if (this.#active || (this.#timer && !this.#stopped)) throw new Error("shadow_active");
    this.#db.close();
  }
}
