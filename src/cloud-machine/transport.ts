import { lstatSync } from "node:fs";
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
const keys: Record<string, string[]> = {
  shadow_check: ["job_id", "grant_id"],
  start: ["job_id", "execution_id"],
  claim: ["request_id"],
  job: ["job_id"],
  publish: ["job_id", "analysis", "digest"],
  report: ["job_id", "error_code"],
  feedback_pending: [],
  feedback_replay: ["after_event_id"],
  feedback_outbox: ["job_id"],
  feedback_ack: ["job_id", "event_id", "receipt_id"],
};
/** Fixed capability: no host, token, cookies, redirect, arbitrary action or automatic retry. */
export async function paMachineRequest(input: Record<string, unknown>, fetcher = fetch) {
  const action = input.action;
  // A claim may report the worker's configured model (item 10); older PA ignores nothing silently:
  // the field is allow-listed here, in the egress relay and in PA.
  const reportsModel = action === "claim" && Object.hasOwn(input, "model");
  if (reportsModel && !isBrainModel(input.model)) throw new PaTransportError("invalid_request");
  const expected = [
    "action",
    ...(typeof action === "string" ? (keys[action] ?? []) : []),
    ...(reportsModel ? ["model"] : []),
  ];
  if (
    typeof action !== "string" ||
    !Object.hasOwn(keys, action) ||
    Object.keys(input).sort().join("|") !== expected.sort().join("|")
  )
    throw new PaTransportError("invalid_request");
  for (const key of ["request_id", "job_id", "event_id", "receipt_id", "execution_id", "grant_id"])
    if (key in input && (typeof input[key] !== "string" || !UUID.test(input[key])))
      throw new PaTransportError("invalid_request");
  if (
    action === "feedback_replay" &&
    input.after_event_id !== null &&
    (typeof input.after_event_id !== "string" || !UUID.test(input.after_event_id))
  )
    throw new PaTransportError("invalid_request");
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
        (/^BRAIN_[A-Z_]{1,60}$/.test(data.code) ||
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
          ].includes(data.code))
          ? data.code
          : "pa_unavailable";
      throw new PaTransportError(
        code,
        typeof data.job_id === "string" && UUID.test(data.job_id) ? data.job_id : undefined,
      );
    }
    return data;
  } catch (error) {
    if (error instanceof PaTransportError) throw error;
    throw new PaTransportError("transport_outcome_unknown");
  }
}
