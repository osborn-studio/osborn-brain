import { lstatSync } from "node:fs";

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
export function jevEgressFetch(url: string, init: RequestInit): Promise<Response> {
  if (url !== "https://api.typesafe.ai/v1/systemone" || init.method !== "POST")
    throw new Error("dependency_unavailable");
  return fetch("http://localhost/v1/systemone", {
    method: "POST",
    ...(init.body !== undefined ? { body: init.body } : {}),
    ...(init.signal !== undefined ? { signal: init.signal } : {}),
    headers: {
      "Content-Type": "application/json",
      "X-Osborn-Not-After": String(Date.now() + 5000),
    },
    redirect: "error",
    unix: JEV_EGRESS_SOCKET,
  });
}
