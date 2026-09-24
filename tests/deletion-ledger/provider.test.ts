import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { ledgerHandler, verifyStorageConfig } from "../../src/deletion-ledger/provider.ts";

describe("single-primary durability admission", () => {
  const healthy = {
    version: "PostgreSQL 18.4 on Linux",
    method: "fdatasync",
    standbys: "",
    fsync: "on",
    full_page_writes: "on",
    recovery: false,
    has_replicas: false,
  };
  const fixture = (row: Record<string, unknown>) => (async () => [row]) as unknown as SQL;
  test("rejects async HA even when synchronous_standby_names is empty", async () => {
    await verifyStorageConfig(fixture(healthy));
    await expect(verifyStorageConfig(fixture({ ...healthy, has_replicas: true }))).rejects.toThrow(
      "durability gate closed",
    );
    await expect(
      verifyStorageConfig(fixture({ ...healthy, has_replicas: undefined })),
    ).rejects.toThrow("durability gate closed");
  });
  test("synchronous HA and standby recovery remain unsupported", async () => {
    for (const patch of [
      { standbys: "replica" },
      { recovery: true },
      { fsync: "off" },
      { full_page_writes: "off" },
    ]) {
      await expect(verifyStorageConfig(fixture({ ...healthy, ...patch }))).rejects.toThrow(
        "durability gate closed",
      );
    }
  });
});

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
