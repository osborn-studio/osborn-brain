import { describe, expect, test } from "bun:test";
import { ledgerHandler } from "../../src/deletion-ledger/provider.ts";

const ns = "00000000-0000-4000-8000-000000000001";
const token = "t".repeat(32);
const request = (body: unknown, authorization = `Bearer ${token}`) =>
  new Request("http://localhost/v1/deletion-ledger", {
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
describe("deletion ledger HTTP boundary", () => {
  test("rejects unauthenticated, oversized and wrong namespace before storage", async () => {
    let calls = 0;
    const handler = ledgerHandler(token, ns, async () => {
      calls++;
      return {};
    });
    expect((await handler(request({}, "wrong"))).status).toBe(401);
    expect((await handler(request({}))).status).toBe(409);
    expect((await handler(request({ namespace_id: ns, body: "x".repeat(3000) }))).status).toBe(413);
    expect(calls).toBe(0);
  });
  test("awaits durable store and never leaks database errors", async () => {
    const handler = ledgerHandler(token, ns, async () => {
      throw new Error("private database password");
    });
    const r = await handler(request({ namespace_id: ns }));
    expect(r.status).toBe(503);
    expect(await r.text()).not.toContain("password");
    expect(r.headers.get("cache-control")).toBe("no-store");
  });
});
