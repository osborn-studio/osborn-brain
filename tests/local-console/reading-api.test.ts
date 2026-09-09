import { expect, test } from "bun:test";
import { SessionManager } from "../../src/local-console/api.ts";
import type { ConsoleControl } from "../../src/local-console/control.ts";
import { handleConsoleRequest } from "../../src/local-console/server.ts";

const origin = "http://127.0.0.1:43127";
const planId = `rplan_${"a".repeat(64)}`;
const version = "ver_00000000-0000-4000-8000-000000000001";
async function fixture() {
  const calls: string[] = [];
  const control = {
    latestReadingPlan() {
      return null;
    },
    readingPlan(id: string) {
      calls.push(id);
      return { plan_id: id };
    },
    createReadingPlan(input: unknown) {
      calls.push("create");
      return input;
    },
    saveReadingFeedback(input: unknown) {
      calls.push("feedback");
      return input;
    },
    readingSource(plan: string, id: string) {
      calls.push(`${plan}:${id}`);
      return { source_text: "<script>untrusted article</script>", version_id: id };
    },
  } as unknown as ConsoleControl;
  const sessions = new SessionManager();
  const call = (route: string, init: RequestInit = {}) =>
    handleConsoleRequest(
      new Request(`${origin}${route}`, {
        ...init,
        headers: { Host: "127.0.0.1:43127", ...init.headers },
      }),
      43127,
      { control, sessions },
    );
  const page = await call("/");
  const cookie = page.headers.get("set-cookie")?.split(";")[0];
  const csrf = page.headers.get("x-csrf-token");
  if (!cookie || !csrf) throw new Error("missing_session_fixture");
  const headers = {
    Cookie: cookie,
    Origin: origin,
    "X-CSRF-Token": csrf,
    "Content-Type": "application/json",
  };
  return { calls, call, headers };
}

test("reading plan and frozen source routes require session and exact registered ID shapes", async () => {
  const f = await fixture();
  for (const route of [
    "/api/reading-plans/latest",
    `/api/reading-plans/${planId}`,
    `/api/reading-plans/${planId}/sources/${version}`,
  ]) {
    expect((await f.call(route)).status).toBe(401);
    expect((await f.call(route, { headers: f.headers })).status).toBe(200);
  }
  expect(
    await (await f.call("/api/reading-plans/latest", { headers: f.headers })).json(),
  ).toBeNull();
  expect(f.calls).toContain(`${planId}:${version}`);
  for (const suffix of [
    "not-a-plan",
    `${planId}/sources/arbitrary`,
    `${planId}/sources/${version}/extra`,
  ])
    expect((await f.call(`/api/reading-plans/${suffix}`, { headers: f.headers })).status).toBe(404);
});

test("plan and feedback writes reject foreign origin, missing CSRF and non-JSON before dispatch", async () => {
  const f = await fixture();
  for (const route of ["/api/reading-plans", "/api/reading-feedback"]) {
    for (const patch of [
      { Origin: "https://example.com" },
      { "X-CSRF-Token": "" },
      { "Content-Type": "text/plain" },
    ])
      expect(
        (await f.call(route, { method: "POST", headers: { ...f.headers, ...patch }, body: "{}" }))
          .status,
      ).toBeGreaterThanOrEqual(400);
    expect(
      (await f.call(route, { method: "POST", headers: f.headers, body: '{"constructor":{}}' }))
        .status,
    ).toBe(400);
    expect(
      (
        await f.call(route, {
          method: "POST",
          headers: f.headers,
          body: '{"idempotency_key":"test"}',
        })
      ).status,
    ).toBe(201);
  }
  expect(f.calls).toEqual(["create", "feedback"]);
  expect(
    (await f.call("/api/reading-plans/latest", { method: "POST", headers: f.headers, body: "{}" }))
      .status,
  ).toBe(405);
});
