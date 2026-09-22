import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../src/local-console/api.ts";
import { type Scope, type SourceRef, sha256 } from "../../src/pa-bridge/contracts.ts";
import { ShadowStore } from "../../src/pa-bridge/shadow.ts";
import { createShadowConsole } from "../../src/pa-bridge/shadow-console.ts";

const roots: string[] = [];
const stores: ShadowStore[] = [];
const origin = "http://127.0.0.1:43131";
const scope: Scope = { user_id: "11111111-1111-4111-8111-111111111111", workspace_id: null };
const source: SourceRef = {
  owner_system: "pa",
  owner_scope: scope,
  source_id: "22222222-2222-4222-8222-222222222222",
  version_id: "33333333-3333-4333-8333-333333333333",
  raw_sha256: "a".repeat(64),
};
const period = {
  actor_ref: scope.user_id,
  owner_scope: scope,
  evaluation_period_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
};
function setup() {
  const root = mkdtempSync(join(tmpdir(), "brain-shadow-console-"));
  roots.push(root);
  const databasePath = join(root, "shadow.sqlite");
  const shadow = new ShadowStore({
    databasePath,
    mainDatabasePath: join(root, "main.sqlite"),
    now: () => "2026-09-22T12:00:00Z",
  });
  stores.push(shadow);
  shadow.openPeriod(period);
  const request = new TextEncoder().encode("PRIVATE_REQUEST_MUST_STAY_SERVER_SIDE");
  const run = shadow.run({
    ...period,
    primitive: "WIKI_REL",
    source_refs: [source],
    request_bytes: request,
    input_cutoff_at: "2026-09-22T11:00:00Z",
    question_version: "v1",
    model: "fixture",
    model_config_sha256: "b".repeat(64),
    adapter_version: "offline/1",
    candidate_set_sha256: "c".repeat(64),
    versions: [{ kind: "wiki", id: "wiki", version: "v1", sha256: "d".repeat(64) }],
    rights: [
      {
        component_ref: "complete-request",
        request_sha256: sha256(request),
        policy_ref: "test-policy",
        local_processing: true,
        external_processing: "deny",
        allowed_processors: [],
        valid_until: null,
      },
    ],
    mode: "fixture",
    fixture: { status: "completed", choice: "relevant", confidence: 0.9 },
  });
  const sessions = new SessionManager();
  const session = sessions.issue(origin);
  let authorized = true;
  const extension = createShadowConsole({
    ...period,
    shadow,
    authorizeSourceRefs(refs) {
      expect(refs).toEqual([source]);
      if (!authorized) throw new Error("policy_blocked");
    },
  });
  const requestFor = (
    pathname: string,
    method = "GET",
    payload?: unknown,
    headers: Record<string, string> = {},
  ) =>
    new Request(origin + pathname, {
      method,
      headers: {
        cookie: session.cookie,
        ...(method === "POST"
          ? { origin, "x-csrf-token": session.csrf, "content-type": "application/json" }
          : {}),
        ...headers,
      },
      ...(payload !== undefined
        ? { body: typeof payload === "string" ? payload : JSON.stringify(payload) }
        : {}),
    });
  const call = async (request: Request) =>
    extension.handle(request, new URL(request.url), sessions);
  return {
    shadow,
    extension,
    databasePath,
    sessions,
    run,
    call,
    requestFor,
    revoke: () => {
      authorized = false;
    },
  };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("explicit isolated shadow review console", () => {
  test("entry and static script preload no output and create no exposure", async () => {
    const f = setup();
    const page = await f.call(f.requestFor("/bridge-shadow"));
    expect(page?.status).toBe(200);
    const html = await page?.text();
    expect(html).toContain("先冻结正常决定");
    expect(html).not.toContain("PRIVATE_REQUEST_MUST_STAY_SERVER_SIDE");
    expect(html).not.toContain("0.9");
    expect(f.shadow.exportExposureLog(period).events).toHaveLength(0);
    expect(f.extension.html).toBe("");
    expect(f.extension.script).toBe("");
    expect(await f.call(f.requestFor("/api/bridge"))).toBeNull();
    const script = await f.call(f.requestFor("/assets/shadow.js"));
    expect(script?.status).toBe(200);
    expect(await script?.text()).not.toContain("innerHTML");
  });
  test("explicit authenticated display commits exposure before returning minimal fixture data", async () => {
    const f = setup();
    const response = await f.call(
      f.requestFor("/api/bridge-shadow/display", "POST", {
        run_id: f.run.run_id,
        acknowledge_evaluation_only: true,
      }),
    );
    expect(response?.status).toBe(200);
    const text = await response?.text();
    expect(text).toContain("relevant");
    expect(text).not.toContain("PRIVATE_REQUEST_MUST_STAY_SERVER_SIDE");
    expect(text).not.toContain("source_refs");
    expect(f.shadow.exportExposureLog(period).events).toHaveLength(1);
  });

  test("a misbound server actor cannot attribute the same viewer's exposure to a ghost", async () => {
    const f = setup();
    const ghost = createShadowConsole({
      ...period,
      actor_ref: "ghost",
      shadow: f.shadow,
      authorizeSourceRefs() {},
    });
    const request = f.requestFor("/api/bridge-shadow/display", "POST", {
      run_id: f.run.run_id,
      acknowledge_evaluation_only: true,
    });
    const response = await ghost.handle(request, new URL(request.url), f.sessions);
    expect(response?.status).toBe(403);
    expect(await response?.text()).not.toContain("relevant");
    expect(f.shadow.exportExposureLog(period).events).toHaveLength(0);
  });
  test("missing session, CSRF, acknowledgment, duplicate keys, large bodies and bad origin cannot expose", async () => {
    const f = setup();
    const body = { run_id: f.run.run_id, acknowledge_evaluation_only: true };
    for (const [headers, status] of [
      [{ cookie: "" }, 401],
      [{ "x-csrf-token": "bad" }, 403],
      [{ origin: "https://attacker.invalid" }, 403],
    ] as const)
      expect(
        (await f.call(f.requestFor("/api/bridge-shadow/display", "POST", body, headers)))?.status,
      ).toBe(status);
    expect(
      (
        await f.call(
          f.requestFor("/api/bridge-shadow/display", "POST", {
            ...body,
            acknowledge_evaluation_only: false,
          }),
        )
      )?.status,
    ).toBe(400);
    expect(
      (
        await f.call(
          f.requestFor(
            "/api/bridge-shadow/display",
            "POST",
            `{"run_id":"${f.run.run_id}","run_id":"${f.run.run_id}","acknowledge_evaluation_only":true}`,
          ),
        )
      )?.status,
    ).toBe(400);
    expect(
      (await f.call(f.requestFor("/api/bridge-shadow/display", "POST", "a".repeat(5000))))?.status,
    ).toBe(413);
    expect(f.shadow.exportExposureLog(period).events).toHaveLength(0);
  });
  test("revoked source permissions and a failed exposure transaction never return the result", async () => {
    const f = setup();
    const body = { run_id: f.run.run_id, acknowledge_evaluation_only: true };
    f.revoke();
    const blocked = await f.call(f.requestFor("/api/bridge-shadow/display", "POST", body));
    expect(blocked?.status).toBe(403);
    expect(await blocked?.text()).not.toContain("relevant");
    const other = setup();
    const db = new Database(other.databasePath);
    db.exec(
      "CREATE TRIGGER fail_write BEFORE INSERT ON shadow_exposures BEGIN SELECT RAISE(ABORT,'forced'); END;",
    );
    const failed = await other.call(
      other.requestFor("/api/bridge-shadow/display", "POST", { ...body, run_id: other.run.run_id }),
    );
    expect(failed?.status).toBe(503);
    expect(await failed?.text()).not.toContain("relevant");
    expect(other.shadow.exportExposureLog(period).events).toHaveLength(0);
    db.close();
  });
});
