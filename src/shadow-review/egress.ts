import { lstatSync } from "node:fs";
import { type ShadowTransport, ShadowTransportNotDispatchedError } from "./jev.ts";

export const JEV_EGRESS_SOCKET = "/run/osborn-brain-jev-egress/jev.sock";
// A placeholder, never forwarded upstream. Only the relay can read the API key.
export const JEV_EGRESS_CREDENTIAL = "unix-relay-holds-the-credential";
export function checkJevEgress() {
  try {
    if (process.platform !== "linux") throw new Error();
    const parent = lstatSync("/run/osborn-brain-jev-egress");
    const socket = lstatSync(JEV_EGRESS_SOCKET);
    if (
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
    throw new Error("dependency_unavailable");
  }
}
export function jevEgressFetch(
  url: string,
  init: RequestInit,
  notAfterMs: number,
): Promise<Response> {
  if (
    !Number.isSafeInteger(notAfterMs) ||
    notAfterMs <= Date.now() ||
    notAfterMs > Date.now() + 5000 ||
    url !== "https://api.typesafe.ai/v1/systemone" ||
    init?.method !== "POST" ||
    typeof init.body !== "string" ||
    Buffer.byteLength(init.body) > 750000
  )
    throw new ShadowTransportNotDispatchedError("dependency_unavailable");
  return fetch("http://localhost/v1/systemone", {
    method: "POST",
    ...(init.body !== undefined ? { body: init.body } : {}),
    ...(init.signal !== undefined ? { signal: init.signal } : {}),
    headers: {
      "Content-Type": "application/json",
      "X-Osborn-Not-After": String(notAfterMs),
    },
    redirect: "error",
    unix: JEV_EGRESS_SOCKET,
  });
}

// Transport evidence only: absent/unrecognized metadata never proves non-dispatch.
export function jevEgressStage(response: Response): "rejected" | "dispatched" | "unknown" {
  const stage = response.headers.get("X-Osborn-Egress-Stage");
  return stage === "rejected" || stage === "dispatched" ? stage : "unknown";
}

/** Stage metadata is trusted only from this fixed local relay, never direct provider HTTP. */
export const jevRelayTransport: ShadowTransport = {
  async dispatch(url, init, notAfterMs) {
    try {
      checkJevEgress();
    } catch {
      throw new ShadowTransportNotDispatchedError("dependency_unavailable");
    }
    const response = await jevEgressFetch(url, init, notAfterMs);
    return { response, stage: jevEgressStage(response) };
  },
};
