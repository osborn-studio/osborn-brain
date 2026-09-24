import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { BrainArtifact } from "../local-console/artifacts.ts";
import { privateDirectory, safeRuntimePath } from "../local-console/instance-lock.ts";
import type { ContentPolicy } from "../security/provider-policy.ts";
import { type ReviewInput, reviewShadow, ShadowNotDispatchedError, validateInput } from "./jev.ts";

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
}
export interface QueueOptions {
  root: string;
  maxCalls: number;
  grant: () => unknown;
  apiKey: () => string;
  canDispatch?: () => boolean;
  fetch?: typeof fetch;
}
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
/** A separate, non-authoritative queue. Never writes the article DB or publication state. */
export class ShadowQueue implements ShadowSink {
  readonly #db: Database;
  readonly #options: QueueOptions;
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
    this.#options = { ...options };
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
        const rows = this.#db
          .query("SELECT DISTINCT raw_hash FROM shadow_jobs WHERE state='pending'")
          .all() as { raw_hash: string }[];
        for (const row of rows)
          if (!hashes.has(row.raw_hash))
            this.#db
              .query(
                "UPDATE shadow_jobs SET state='blocked',payload='',error='grant_denied' WHERE state='pending' AND raw_hash=?",
              )
              .run(row.raw_hash);
      })
      .immediate();
  }
  enqueue(article: ShadowArticle) {
    try {
      this.#enqueue(article);
    } catch (error) {
      this.#errors++;
      throw error;
    }
  }
  #enqueue({ artifact, document, policy }: ShadowArticle) {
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
    const rows: { id: string; input: ReviewInput }[] = [];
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
      rows.push({ id: digest({ artifact: artifact.artifact_id, part: i / 8, input }), input });
    }
    this.#db
      .transaction(() => {
        const spent = this.#db
          .query("SELECT coalesce(sum(reserved),0) AS n FROM shadow_jobs")
          .get() as { n: number };
        if (spent.n >= this.#options.maxCalls) {
          this.#skipped++;
          return;
        }
        const count = this.#db.query("SELECT count(*) AS n FROM shadow_jobs").get() as {
          n: number;
        };
        if (count.n + rows.length > 10_000) throw new Error("shadow_queue_limit");
        for (const row of rows)
          this.#db
            .query(
              "INSERT OR IGNORE INTO shadow_jobs (id,raw_hash,payload,state) VALUES (?,?,?,'pending')",
            )
            .run(row.id, artifact.raw_sha256, JSON.stringify(row.input));
      })
      .immediate();
  }
  view() {
    return {
      errors: this.#errors,
      skippedEnqueueAttempts: this.#skipped,
      counts: this.#db
        .query("SELECT state,count(*) AS count FROM shadow_jobs GROUP BY state")
        .all(),
      reservations: (
        this.#db.query("SELECT coalesce(sum(reserved),0) AS n FROM shadow_jobs").get() as {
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
    const key = this.#preflight();
    const row = this.#db
      .transaction(() => {
        const active = this.#db
          .query("SELECT count(*) AS n FROM shadow_jobs WHERE state='running'")
          .get() as { n: number };
        const spent = this.#db
          .query("SELECT coalesce(sum(reserved),0) AS n FROM shadow_jobs")
          .get() as { n: number };
        if (active.n || spent.n >= this.#options.maxCalls) return null;
        const candidate = this.#db
          .query("SELECT * FROM shadow_jobs WHERE state='pending' ORDER BY rowid LIMIT 1")
          .get() as Row | null;
        if (!candidate) return null;
        if (!this.#allowed(candidate.raw_hash)) {
          this.#db
            .query(
              "UPDATE shadow_jobs SET state='blocked',payload='',error='grant_denied' WHERE id=? AND state='pending'",
            )
            .run(candidate.id);
          return null;
        }
        this.#db
          .query("UPDATE shadow_jobs SET state='running',reserved=1 WHERE id=? AND state='pending'")
          .run(candidate.id);
        return candidate;
      })
      .immediate();
    if (!row) return;
    try {
      const input: unknown = JSON.parse(row.payload);
      validateInput(input);
      const result = await reviewShadow(input, {
        enabled: true,
        apiKey: key,
        receiptsDirectory: path.join(this.#options.root, "receipts"),
        ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
        onDispatch: () => {
          if (
            !this.#allowed(row.raw_hash) ||
            (this.#options.canDispatch && !this.#options.canDispatch())
          )
            throw new Error("shadow_grant_denied");
        },
      });
      if (result.status === "disabled") throw new Error("unexpected_disabled");
      this.#db
        .query(
          "UPDATE shadow_jobs SET state=?,payload='',receipt=?,error=? WHERE id=? AND state='running'",
        )
        .run(
          result.status,
          JSON.stringify(result),
          result.status === "failed" ? result.error : null,
          row.id,
        );
    } catch (error) {
      if (error instanceof ShadowNotDispatchedError) {
        this.#db
          .query(
            "UPDATE shadow_jobs SET state='blocked',reserved=0,payload='',error='not_dispatched' WHERE id=? AND state='running'",
          )
          .run(row.id);
        return;
      }
      // Reservation is never refunded or automatically re-leased after an uncertain call.
      this.#db
        .query(
          "UPDATE shadow_jobs SET error='manual_review_required' WHERE id=? AND state='running'",
        )
        .run(row.id);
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
