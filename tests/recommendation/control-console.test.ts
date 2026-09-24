import { expect, test } from "bun:test";
import { startConsole } from "../../src/local-console/server.ts";
import {
  createPolicyConsole,
  createPolicyTransport,
} from "../../src/recommendation/control-console.ts";

test("loopback control requires session + origin + CSRF; bearer stays server side", async () => {
  let calls = 0;
  const server = startConsole({
    port: 0,
    extension: createPolicyConsole(async (v) => {
      calls++;
      return { ok: true, input: v };
    }),
  });
  try {
    const url = `http://127.0.0.1:${server.port}`;
    const page = await fetch(url + "/reading-policy");
    const html = await page.text();
    expect(html).toContain("版本控制");
    const csrf = html.match(/name="csrf-token" content="([^"]+)"/)?.[1] ?? "";
    const cookie = page.headers.get("set-cookie")?.split(";")[0] ?? "";
    const send = (headers: Record<string, string>) =>
      fetch(url + "/api/reading-policy", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ action: "status" }),
      });
    expect((await send({})).status).toBe(403);
    expect((await send({ Origin: url, Cookie: cookie })).status).toBe(403);
    expect((await send({ Origin: url, Cookie: cookie, "X-CSRF-Token": csrf })).status).toBe(200);
    expect(calls).toBe(1);
  } finally {
    server.stop(true);
  }
});
test("transport pins HTTPS endpoint and sends dedicated credential only upstream", async () => {
  expect(() =>
    createPolicyTransport("http://pa.test/api/brain-policy-control", "x".repeat(32)),
  ).toThrow();
  const call = createPolicyTransport(
    "https://pa.test/api/brain-policy-control",
    "x".repeat(32),
    (async (url, init) => {
      expect(String(url)).toBe("https://pa.test/api/brain-policy-control");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + "x".repeat(32));
      return Response.json({ ok: true });
    }) as typeof fetch,
  );
  expect(await call({ action: "status" })).toEqual({ ok: true });
});
