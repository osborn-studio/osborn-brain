import { ArticleSearchError } from "./article-search.ts";
import { BackupError } from "./backup.ts";
import {
  BACKUP_ERROR_CODES,
  type BackupOperation,
  type BackupTarget,
  type FixedBackupControl,
  unconfiguredBackupStatus,
} from "./backup-control.ts";
import type { ConsoleControl } from "./control.ts";
import { exactKeys } from "./store.ts";

export const MAX_BODY_BYTES = 131072;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const COOKIE = "osborn_session";
interface Session {
  csrf: string;
  origin: string;
  expires: number;
}
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
export class SessionManager {
  readonly #sessions = new Map<string, Session>();
  readonly #now: () => number;
  readonly #ttl: number;
  constructor(options: { now?: () => number; ttlMs?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#ttl = options.ttlMs ?? 15 * 60_000;
    if (!Number.isSafeInteger(this.#ttl) || this.#ttl < 1 || this.#ttl > 30 * 60_000)
      throw new Error("invalid_session_ttl");
  }
  issue(origin: string) {
    for (const [token, session] of this.#sessions)
      if (session.expires <= this.#now()) this.#sessions.delete(token);
    if (this.#sessions.size >= 128) throw new ApiError(503, "session_capacity");
    const token = randomToken();
    const csrf = randomToken();
    this.#sessions.set(token, { csrf, origin, expires: this.#now() + this.#ttl });
    return {
      cookie: `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(1, Math.floor(this.#ttl / 1000))}`,
      csrf,
    };
  }
  authenticate(request: Request, origin: string, write: boolean): void {
    if (request.headers.has("authorization")) throw new ApiError(401, "invalid_session");
    const cookie = request.headers.get("cookie") ?? "";
    if (cookie.includes(",") || cookie.length > 4096) throw new ApiError(401, "invalid_session");
    const values = cookie
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part.split("=")[0] === COOKIE);
    if (values.length !== 1 || !new RegExp(`^${COOKIE}=[a-f0-9]{64}$`).test(values[0] ?? ""))
      throw new ApiError(401, "invalid_session");
    const token = values[0]?.slice(COOKIE.length + 1) ?? "";
    const session = this.#sessions.get(token);
    if (!session || session.expires <= this.#now() || session.origin !== origin) {
      if (session && session.expires <= this.#now()) this.#sessions.delete(token);
      throw new ApiError(401, "invalid_session");
    }
    if (write && request.headers.get("x-csrf-token") !== session.csrf)
      throw new ApiError(403, "invalid_csrf");
  }
}
function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
}

export function apiJson(value: unknown, status = 200): Response {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) throw new ApiError(413, "response_too_large");
  return new Response(body, {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
export function apiFailure(error: unknown): Response {
  if (error instanceof ApiError) return apiJson({ error: { code: error.code } }, error.status);
  if (error instanceof BackupError && BACKUP_ERROR_CODES.includes(error.code))
    return apiJson({ error: { code: error.code } }, 409);
  const code = error instanceof Error ? error.message : "";
  const known: Record<string, number> = {
    budget_reconciliation_required: 409,
    budget_reconciliation_conflict: 409,
    budget_invalid_reconciliation: 400,
    source_access_blocked: 403,
    bridge_acceptance_required: 403,
    external_processing_denied: 403,
    reading_idempotency_conflict: 409,
    reading_plan_unavailable: 404,
    reading_binding_mismatch: 409,
    reading_source_mismatch: 409,
    reading_source_unavailable: 409,
    invalid_reading_plan: 400,
    inbox_unavailable: 503,
    ima_source_unavailable: 404,
    ima_source_changed: 409,
    ima_read_failed: 409,
    ima_unsafe_path: 409,
    invalid_input: 400,
    invalid_read_id: 400,
    invalid_pipeline_input: 400,
    binding_mismatch: 400,
    invalid_budget_batch: 400,
    not_found: 404,
    unknown_job: 404,
    unknown_version: 404,
    artifact_unavailable: 404,
    source_unavailable: 404,
    idempotency_conflict: 409,
    revision_conflict: 409,
    processing_revision_conflict: 409,
    budget_batch_conflict: 409,
    artifact_ambiguous: 409,
    retry_not_allowed: 409,
    control_busy: 409,
    backup_unconfigured: 503,
    backup_not_verified: 409,
    worker_instance_active: 409,
    processing_input_unavailable: 409,
    budget_batch_not_found: 409,
  };
  return Object.hasOwn(known, code)
    ? apiJson({ error: { code } }, known[code])
    : apiJson({ error: { code: "internal_error" } }, 500);
}

const jobId = "job_[a-f0-9]{64}";
const artifactId = "art_[a-f0-9]{64}";
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const routes = [
  ["GET", /^\/api\/reading-plans\/latest$/],
  ["GET", /^\/api\/reading-plans\/(rplan_[a-f0-9]{64})$/],
  ["GET", new RegExp(`^/api/reading-plans/(rplan_[a-f0-9]{64})/sources/(ver_${uuid})$`)],
  ["POST", /^\/api\/reading-plans$/],
  ["POST", /^\/api\/reading-feedback$/],
  ["GET", /^\/api\/inbox$/],
  ["GET", /^\/api\/inbox\/(inb_[a-f0-9]{64})\/source$/],
  ["POST", /^\/api\/inbox\/scan$/],
  ["GET", /^\/api\/backup\/status$/],
  ["POST", /^\/api\/backup\/(internal|independent)\/(create|verify|restore-candidate)$/],
  ["GET", /^\/api\/control\/status$/],
  ["GET", /^\/api\/jobs$/],
  ["GET", new RegExp(`^/api/jobs/(${jobId})$`)],
  ["GET", new RegExp(`^/api/artifacts/(${artifactId})$`)],
  ["GET", /^\/api\/judgments$/],
  ["GET", new RegExp(`^/api/judgments/(jdg_${uuid})$`)],
  ["GET", /^\/api\/wiki-revisions$/],
  ["GET", new RegExp(`^/api/wiki-revisions/(wiki_${uuid})$`)],
  ["POST", /^\/api\/batches$/],
  ["POST", /^\/api\/articles\/search$/],
  ["POST", new RegExp(`^/api/jobs/(${jobId})/retry$`)],
  ["POST", /^\/api\/control\/(pause|resume)$/],
  ["POST", /^\/api\/control\/machine-abandon$/],
  ["POST", /^\/api\/control\/machine-admission$/],
  ["POST", /^\/api\/control\/machine-budget-reconcile$/],
  ["POST", /^\/api\/control\/machine-budget-reconcile-request$/],
  ["POST", /^\/api\/judgments$/],
  ["POST", /^\/api\/wiki-revisions$/],
] as const;

/** The server supplies an already checked exact loopback authority and origin. */
export async function handleControlApi(
  request: Request,
  url: URL,
  sessions: SessionManager,
  control?: ConsoleControl,
  backupControl?: FixedBackupControl,
): Promise<Response> {
  try {
    const matches = routes.filter(([, pattern]) => pattern.test(url.pathname));
    if (!matches.length) throw new ApiError(404, "not_found");
    const selected = matches.find(([method]) => method === request.method);
    if (!selected) {
      const response = apiJson({ error: { code: "method_not_allowed" } }, 405);
      response.headers.set("Allow", [...new Set(matches.map(([method]) => method))].join(", "));
      return response;
    }
    const write = request.method === "POST";
    if (write && request.headers.get("origin") !== url.origin)
      throw new ApiError(403, "invalid_origin");
    sessions.authenticate(request, url.origin, write);
    if (
      write &&
      !/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "")
    )
      throw new ApiError(415, "json_required");
    if (request.headers.has("content-encoding")) throw new ApiError(415, "encoding_not_supported");
    const backup = backupControl ?? control?.backupControl;
    if (url.pathname === "/api/backup/status")
      return apiJson(backup?.status() ?? unconfiguredBackupStatus());
    if (url.pathname.startsWith("/api/backup/")) {
      const body = await readBody(request);
      exactKeys(body, []);
      if (!backup) throw new ApiError(503, "backup_unconfigured");
      const match = selected[1].exec(url.pathname);
      if (!match) throw new ApiError(404, "not_found");
      return apiJson(
        backup.execute(match[1] as BackupTarget, match[2] as BackupOperation, body),
        202,
      );
    }
    if (!control) throw new ApiError(503, "control_unavailable");
    const id = selected[1].exec(url.pathname)?.[1] ?? "";
    if (!write) {
      if (url.pathname === "/api/reading-plans/latest") return apiJson(control.latestReadingPlan());
      if (url.pathname.startsWith("/api/reading-plans/")) {
        const versionId = selected[1].exec(url.pathname)?.[2];
        return apiJson(versionId ? control.readingSource(id, versionId) : control.readingPlan(id));
      }
      if (url.pathname === "/api/inbox") return apiJson(control.inbox());
      if (url.pathname.startsWith("/api/inbox/")) return apiJson(await control.inboxSource(id));
      if (url.pathname === "/api/control/status")
        return apiJson({ ...control.status(), ...(backup ? { backup: backup.status() } : {}) });
      if (url.pathname === "/api/jobs") return apiJson(control.jobs());
      if (url.pathname === "/api/judgments") return apiJson(control.judgments());
      if (url.pathname === "/api/wiki-revisions") return apiJson(control.revisions());
      if (url.pathname.startsWith("/api/jobs/")) return apiJson(control.job(id));
      if (url.pathname.startsWith("/api/artifacts/")) return apiJson(control.artifact(id));
      if (url.pathname.startsWith("/api/judgments/")) return apiJson(control.judgment(id));
      return apiJson(control.revision(id));
    }
    const body = await readBody(request);
    // The console rejects query strings, so this read-only search takes a JSON body.
    if (url.pathname === "/api/articles/search") {
      exactKeys(body, [], ["q", "from", "to", "limit"]);
      const params: Record<string, string | undefined> = {};
      for (const key of ["q", "from", "to", "limit"] as const) {
        const value = body[key];
        if (value !== undefined && typeof value !== "string")
          throw new ApiError(400, "invalid_query");
        params[key] = value;
      }
      try {
        return apiJson(control.searchArticles(params));
      } catch (error) {
        if (error instanceof ArticleSearchError) throw new ApiError(400, error.code);
        throw error;
      }
    }
    if (url.pathname === "/api/reading-plans")
      return apiJson(
        control.createReadingPlan(body as Parameters<ConsoleControl["createReadingPlan"]>[0]),
        201,
      );
    if (url.pathname === "/api/reading-feedback")
      return apiJson(
        control.saveReadingFeedback(body as Parameters<ConsoleControl["saveReadingFeedback"]>[0]),
        201,
      );
    if (url.pathname === "/api/inbox/scan") {
      exactKeys(body, []);
      return apiJson(control.scanInbox(body), 202);
    }
    if (url.pathname === "/api/batches")
      return apiJson(control.batch(body as Parameters<ConsoleControl["batch"]>[0]), 202);
    if (url.pathname === "/api/judgments")
      return apiJson(
        control.saveJudgment(body as Parameters<ConsoleControl["saveJudgment"]>[0]),
        201,
      );
    if (url.pathname === "/api/wiki-revisions")
      return apiJson(
        control.saveWikiRevision(body as Parameters<ConsoleControl["saveWikiRevision"]>[0]),
        201,
      );
    if (url.pathname === "/api/control/machine-budget-reconcile")
      return apiJson(control.reconcileMachineBudget(body));
    if (url.pathname === "/api/control/machine-budget-reconcile-request")
      return apiJson(control.requestMachineBudgetReconciliation(body));
    if (url.pathname === "/api/control/machine-admission")
      return apiJson(control.machineAdmission(body));
    if (url.pathname === "/api/control/machine-abandon")
      return apiJson(control.abandonMachine(body));
    exactKeys(body, []);
    if (url.pathname === "/api/control/pause") return apiJson(control.pause());
    if (url.pathname === "/api/control/resume") return apiJson(control.resume());
    return apiJson(control.retry(id), 202);
  } catch (error) {
    return apiFailure(error);
  }
}

async function readBody(request: Request): Promise<unknown> {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES))
    throw new ApiError(413, "body_too_large");
  if (!request.body) throw new ApiError(400, "invalid_json");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ApiError(408, "body_timeout")), 5000);
  });
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), timeout]);
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) throw new ApiError(413, "body_too_large");
      chunks.push(value);
    }
    if (length !== null && total !== Number(length)) throw new ApiError(400, "invalid_json");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    const body: unknown = JSON.parse(text);
    rejectPrototypeKeys(body);
    return body;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, "invalid_json");
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
function rejectPrototypeKeys(value: unknown, depth = 0): void {
  if (depth > 20) throw new ApiError(400, "invalid_json");
  if (typeof value === "string" && !value.isWellFormed()) throw new ApiError(400, "invalid_json");
  if (value && typeof value === "object")
    for (const [key, child] of Object.entries(value)) {
      if (["__proto__", "prototype", "constructor"].includes(key))
        throw new ApiError(400, "invalid_json");
      rejectPrototypeKeys(child, depth + 1);
    }
}
