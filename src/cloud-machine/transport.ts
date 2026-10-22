import { lstatSync } from "node:fs";
import { hashBytes } from "../capture/local-source.ts";
import { stableJson } from "../local-console/curation.ts";
import { isBrainModel } from "./models.ts";

export const PA_MACHINE_SOCKET = "/run/osborn-brain-pa-egress/pa.sock";
export const PA_MACHINE_PROTOCOL = "pa-brain-machine/1";
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export class PaTransportError extends Error {
  constructor(
    readonly code: string,
    readonly jobId?: string,
  ) {
    super(code);
  }
}
export function checkPaEgress() {
  try {
    const parent = lstatSync("/run/osborn-brain-pa-egress");
    const socket = lstatSync(PA_MACHINE_SOCKET);
    if (
      process.platform !== "linux" ||
      !parent.isDirectory() ||
      parent.uid !== 0 ||
      (parent.mode & 0o022) !== 0 ||
      !socket.isSocket() ||
      socket.uid !== 0 ||
      socket.gid !== process.getgid?.() ||
      (socket.mode & 0o777) !== 0o660
    )
      throw new Error();
  } catch {
    throw new PaTransportError("pa_egress_unavailable");
  }
}
/** Protocol 2 (spec 3.2). The egress relay adds the fixed `X-PA-Machine-Protocol: 2` header;
 * every tenant operation names its user and PA echoes it. Mirrors deepseek-egress.py. */
export const PA_TRANSPORT_VERSION = 2;
export const TOKEN = /^[A-Za-z0-9._:-]{1,128}$/;
const keys: Record<string, string[]> = {
  shadow_check: ["job_id", "grant_id", "user_id"],
  start: ["job_id", "execution_id", "user_id", "attempt"],
  claim: ["request_id", "user_id"],
  job: ["job_id", "user_id"],
  publish: ["job_id", "user_id", "attempt", "analysis", "usage", "digest"],
  report: ["job_id", "user_id", "attempt", "error_code"],
  feedback_pending: ["user_id"],
  feedback_replay: ["user_id", "after_event_id"],
  feedback_outbox: ["job_id", "user_id"],
  feedback_ack: ["job_id", "user_id", "event_id", "receipt_id"],
  usage_report: ["user_id", "job_id", "attempt", "usage"],
  erase_pending: [],
  erase_receipt: ["op_id", "user_id", "seq", "log_head_hash", "receipt", "aborted_jobs"],
};
export const REPORT_CODES = [
  "invalid_source",
  "provider_auth",
  "quota",
  "outcome_unknown",
  "validation",
  "dependency_unavailable",
  "bound_exceeded",
] as const;
export interface MachineUsage {
  calls: { input_tokens: number; output_tokens: number; cost_micro_cny: number }[];
  total_micro_cny: number;
  basis_version: string;
}
const uint = (value: unknown, low = 0, high = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= low && value <= high;
const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const sameKeys = (value: Record<string, unknown>, expected: string[]) =>
  Object.keys(value).sort().join("|") === [...expected].sort().join("|");
export function validUsage(usage: unknown): usage is MachineUsage {
  if (!plainObject(usage) || !sameKeys(usage, ["calls", "total_micro_cny", "basis_version"]))
    return false;
  const { calls, total_micro_cny: total, basis_version: basis } = usage;
  if (!Array.isArray(calls) || calls.length > 64 || !uint(total)) return false;
  if (typeof basis !== "string" || !TOKEN.test(basis)) return false;
  let sum = 0;
  for (const call of calls) {
    if (!plainObject(call) || !sameKeys(call, ["input_tokens", "output_tokens", "cost_micro_cny"]))
      return false;
    if (!Object.values(call).every((x) => uint(x))) return false;
    sum += Number(call.cost_micro_cny);
  }
  return sum === total;
}
/** `usage_digest = sha256(canonical_json(usage))`, used by publish, aborted_jobs and usage_report. */
export const usageDigest = (usage: MachineUsage) => hashBytes(stableJson(usage).slice(0, -1));
/** Pure request validation shared by the transport and its tests. Throws PaTransportError. */
export function validatePaRequest(input: Record<string, unknown>) {
  const invalid = () => new PaTransportError("invalid_request");
  const action = input.action;
  if (typeof action !== "string" || !Object.hasOwn(keys, action)) throw invalid();
  // A claim may report the worker's configured model and the per-article bound behind it; a
  // bound_exceeded report carries the bound it relies on (spec 4).
  let extra: string[] = [];
  if (action === "claim") {
    extra = ["model", "bound_micro_cny", "bound_version"].filter((k) => Object.hasOwn(input, k));
    if (extra.includes("bound_micro_cny") !== extra.includes("bound_version")) throw invalid();
  }
  if (action === "report" && input.error_code === "bound_exceeded")
    extra = ["bound_micro_cny", "bound_version"];
  if (!sameKeys(input, ["action", ...(keys[action] ?? []), ...extra])) throw invalid();
  if (extra.includes("model") && !isBrainModel(input.model)) throw invalid();
  if (
    extra.includes("bound_micro_cny") &&
    (!uint(input.bound_micro_cny, 1) ||
      typeof input.bound_version !== "string" ||
      !TOKEN.test(input.bound_version))
  )
    throw invalid();
  for (const key of [
    "request_id",
    "job_id",
    "event_id",
    "receipt_id",
    "execution_id",
    "grant_id",
    "user_id",
    "op_id",
  ])
    if (key in input && (typeof input[key] !== "string" || !UUID.test(input[key]))) throw invalid();
  if ("attempt" in input && !uint(input.attempt, 1, 1000)) throw invalid();
  if (
    action === "feedback_replay" &&
    input.after_event_id !== null &&
    (typeof input.after_event_id !== "string" || !UUID.test(input.after_event_id))
  )
    throw invalid();
  if (action === "publish") {
    if (
      !plainObject(input.analysis) ||
      typeof input.digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(input.digest) ||
      !validUsage(input.usage)
    )
      throw invalid();
  }
  if (action === "usage_report" && !validUsage(input.usage)) throw invalid();
  if (action === "report" && !(REPORT_CODES as readonly unknown[]).includes(input.error_code))
    throw invalid();
  if (action === "erase_receipt") {
    if (
      !uint(input.seq, 1) ||
      typeof input.log_head_hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(input.log_head_hash) ||
      typeof input.receipt !== "string" ||
      !TOKEN.test(input.receipt) ||
      !Array.isArray(input.aborted_jobs) ||
      input.aborted_jobs.length > 2001
    )
      throw invalid();
    for (const job of input.aborted_jobs) {
      if (
        !plainObject(job) ||
        !(
          sameKeys(job, ["job_id", "attempt"]) ||
          // PA rejects a usage without its independent digest (sha256 of canonical_json(usage)).
          (sameKeys(job, ["job_id", "attempt", "usage", "usage_digest"]) &&
            validUsage(job.usage) &&
            job.usage_digest === usageDigest(job.usage))
        ) ||
        typeof job.job_id !== "string" ||
        !UUID.test(job.job_id) ||
        !uint(job.attempt, 1, 1000)
      )
        throw invalid();
    }
  }
}
/** Fixed capability: no host, token, cookies, redirect, arbitrary action or automatic retry. */
export async function paMachineRequest(input: Record<string, unknown>, fetcher = fetch) {
  validatePaRequest(input);
  const body = JSON.stringify(input);
  if (Buffer.byteLength(body) > 1100000) throw new PaTransportError("input_limit");
  const signal = AbortSignal.timeout(35000);
  try {
    const response = await fetcher("http://localhost/api/brain-machine-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Osborn-Not-After": String(Date.now() + 5000),
      },
      body,
      signal,
      redirect: "error",
      unix: PA_MACHINE_SOCKET,
    });
    const reader = response.body?.getReader();
    if (!reader) throw new PaTransportError("transport_outcome_unknown");
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const value = await reader.read();
        if (value.done) break;
        size += value.value.byteLength;
        if (size > 2 * 1024 * 1024) throw new PaTransportError("response_limit");
        parts.push(value.value);
      }
    } finally {
      await reader.cancel();
    }
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    const data = parsed as Record<string, unknown>;
    if (!response.ok || data.ok !== true) {
      const code =
        typeof data.code === "string" &&
        (/^(?:BRAIN_)?[A-Z][A-Z_]{1,60}$/.test(data.code) ||
          [
            "invalid_analysis",
            "invalid_source",
            "citation_invalid",
            "source_conflict",
            "digest_conflict",
            "input_limit",
            "invalid_request",
            "scope_denied",
            "machine_disabled",
            "protocol_required",
          ].includes(data.code))
          ? data.code
          : "pa_unavailable";
      throw new PaTransportError(
        code,
        typeof data.job_id === "string" && UUID.test(data.job_id) ? data.job_id : undefined,
      );
    }
    // Protocol 2: PA echoes the user it served. A reply for another tenant is never accepted.
    if (typeof input.user_id === "string" && data.user_id !== input.user_id)
      throw new PaTransportError("response_user_mismatch");
    return data;
  } catch (error) {
    if (error instanceof PaTransportError) throw error;
    throw new PaTransportError("transport_outcome_unknown");
  }
}
