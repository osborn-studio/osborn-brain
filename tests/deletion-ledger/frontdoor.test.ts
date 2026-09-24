import { expect, test } from "bun:test";
import { containerConfig } from "../../src/deletion-ledger/container-config.ts";
import { ledgerAdmission, ledgerBindHost } from "../../src/deletion-ledger/frontdoor.ts";

const request = () => new Request("http://localhost/v1/deletion-ledger");

test("secret input cannot override container network or durability", () => {
  const secrets = { databaseUrl: "synthetic", token: "synthetic", namespace: "synthetic" };
  expect(containerConfig(secrets).DELETION_LEDGER_DURABILITY_MODE).toBe("managed_sync");
  for (const value of [
    null,
    [],
    {},
    { ...secrets, DELETION_LEDGER_NETWORK: "loopback" },
    { ...secrets, token: 42 },
  ])
    expect(() => containerConfig(value)).toThrow();
});

test("wildcard listening requires explicit container deployment", () => {
  expect(ledgerBindHost(undefined)).toBe("127.0.0.1");
  expect(ledgerBindHost("loopback")).toBe("127.0.0.1");
  expect(ledgerBindHost("container")).toBe("0.0.0.0");
  expect(() => ledgerBindHost("public")).toThrow();
  expect(() => ledgerBindHost("")).toThrow();
});

test("burst exhausts without database calls, replenishes, and is never cached", async () => {
  let calls = 0;
  let clock = 0;
  const handler = ledgerAdmission(
    async () => {
      calls++;
      return new Response(null, { status: 401 });
    },
    () => clock,
  );
  for (let i = 0; i < 64; i++) expect((await handler(request())).status).toBe(401);
  const limited = await handler(request());
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Cache-Control")).toBe("no-store");
  expect(calls).toBe(64);
  clock = 62.5;
  expect((await handler(request())).status).toBe(401);
  expect((await handler(request())).status).toBe(429);
});

test("concurrency slots recover even after handler failure", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const handler = ledgerAdmission(
    async () => {
      await wait;
      throw new Error("synthetic failure");
    },
    () => 0,
  );
  const active = Array.from({ length: 16 }, () => handler(request()).catch(() => "failed"));
  expect((await handler(request())).status).toBe(503);
  release();
  await Promise.all(active);
  await expect(handler(request())).rejects.toThrow("synthetic failure");
});
