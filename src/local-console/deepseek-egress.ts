import { lstatSync } from "node:fs";

export const DEEPSEEK_EGRESS_SOCKET = "/run/osborn-brain-egress/deepseek.sock";
// This is not an API credential and is never sent upstream. The relay owns the key.
export const EGRESS_CREDENTIAL_PLACEHOLDER = "unix-relay-holds-the-credential";

export function checkDeepSeekEgress() {
  try {
    if (process.platform !== "linux") throw new Error();
    const parent = lstatSync("/run/osborn-brain-egress");
    const socket = lstatSync(DEEPSEEK_EGRESS_SOCKET);
    if (
      !parent.isDirectory() ||
      parent.uid !== 0 ||
      (parent.mode & 0o022) !== 0 ||
      !socket.isSocket() ||
      socket.uid !== 0 ||
      socket.gid !== process.getgid?.() ||
      (socket.mode & 0o777) !== 0o660
    )
      throw new Error("dependency_unavailable");
  } catch {
    throw new Error("dependency_unavailable");
  }
}

export function deepSeekEgressFetch(url: string, init: RequestInit): Promise<Response> {
  if (url !== "https://api.deepseek.com/chat/completions" || init.method !== "POST")
    throw new Error("dependency_unavailable");
  // A fixed local Unix socket; no token, arbitrary URL, redirect or proxy configuration.
  return fetch("http://localhost/chat/completions", {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "X-Osborn-Not-After": String(Date.now() + 5000),
    },
    redirect: "error",
    unix: DEEPSEEK_EGRESS_SOCKET,
  });
}
