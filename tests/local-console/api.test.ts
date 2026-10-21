import { expect, test } from "bun:test";
import { SessionManager } from "../../src/local-console/api.ts";
import { parseArticleQuery, searchArticles } from "../../src/local-console/article-search.ts";
import type { ConsoleControl } from "../../src/local-console/control.ts";
import { handleConsoleRequest } from "../../src/local-console/server.ts";

const host = "127.0.0.1:43127";
const origin = `http://${host}`;
async function fixture() {
  let time = 1000;
  let mutations = 0;
  const sessions = new SessionManager({ now: () => time, ttlMs: 1000 });
  const received: { route: string; input: unknown }[] = [];
  const control = {
    machineAdmission(input: unknown) {
      received.push({ route: "admission", input });
      return {};
    },
    reconcileMachineBudget(input: unknown) {
      received.push({ route: "reconcile", input });
      return {};
    },
    requestMachineBudgetReconciliation(input: unknown) {
      received.push({ route: "reconcile-request", input });
      return {};
    },
    abandonMachine() {
      mutations++;
      return { held: 1 };
    },
    pause() {
      mutations++;
      return { paused: true };
    },
    resume() {
      mutations++;
      return { paused: false };
    },
    jobs() {
      return [];
    },
    searchArticles(params: Record<string, string | undefined>) {
      return searchArticles(
        [],
        { source_access_blocked: 0, invalid_source: 0 },
        parseArticleQuery(params),
      );
    },
    artifact() {
      throw new Error("/Users/private/snapshot credential=secret");
    },
  } as unknown as ConsoleControl;
  const options = { sessions, control };
  const call = (route: string, init: RequestInit = {}) =>
    handleConsoleRequest(
      new Request(`${origin}${route}`, { ...init, headers: { Host: host, ...init.headers } }),
      43127,
      options,
    );
  const page = await call("/");
  const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
  const csrf = page.headers.get("x-csrf-token")!;
  const headers = {
    Cookie: cookie,
    Origin: origin,
    "X-CSRF-Token": csrf,
    "Content-Type": "application/json",
    "Sec-Fetch-Site": "same-origin",
  };
  return {
    call,
    page,
    cookie,
    csrf,
    headers,
    options,
    expire() {
      time += 1001;
    },
    mutations: () => mutations,
    received,
  };
}

test("initial page bootstraps memory-only short-lived HttpOnly session and CSRF without URL credentials", async () => {
  const f = await fixture();
  expect(f.page.headers.get("set-cookie")).toContain("HttpOnly");
  expect(f.page.headers.get("set-cookie")).toContain("SameSite=Strict");
  expect(f.csrf).toMatch(/^[a-f0-9]{64}$/);
  const html = await f.page.text();
  expect(html).not.toContain(f.cookie);
  expect(html).toContain(`<meta name="csrf-token" content="${f.csrf}">`);
  expect((await f.call("/api/jobs")).status).toBe(401);
  expect((await f.call("/api/jobs", { headers: { Cookie: f.cookie } })).status).toBe(200);
  expect(
    (await f.call("/api/control/pause", { method: "POST", headers: f.headers, body: "{}" })).status,
  ).toBe(200);
  expect(f.mutations()).toBe(1);
  f.expire();
  expect((await f.call("/api/jobs", { headers: { Cookie: f.cookie } })).status).toBe(401);
  expect(
    (await f.call("/api/control/pause", { method: "POST", headers: f.headers, body: "{}" })).status,
  ).toBe(401);
});
test("machine abandon uses the same session, origin and CSRF gates before any journal mutation", async () => {
  const f = await fixture();
  const body = JSON.stringify({ state_id: "11111111-1111-4111-8111-111111111111" });
  for (const headers of [
    { ...f.headers, Cookie: "" },
    { ...f.headers, "X-CSRF-Token": "" },
    { ...f.headers, Origin: "https://evil.test" },
  ]) {
    expect(
      (await f.call("/api/control/machine-abandon", { method: "POST", headers, body })).status,
    ).toBeGreaterThanOrEqual(400);
  }
  expect(f.mutations()).toBe(0);
  expect(
    (await f.call("/api/control/machine-abandon", { method: "POST", headers: f.headers, body }))
      .status,
  ).toBe(200);
  expect(f.mutations()).toBe(1);
});

test("every mutation rejects missing, duplicate, foreign and malformed credentials before the service", async () => {
  const f = await fixture();
  const variants: Record<string, string>[] = [
    { Origin: "" },
    { Origin: "null" },
    { Origin: "https://evil.example" },
    { Origin: `${origin}, ${origin}` },
    { Host: "evil.example" },
    { Host: `${host}, ${host}` },
    { Host: "localhost:43127" },
    { Cookie: "" },
    { Cookie: `${f.cookie}; ${f.cookie}` },
    { Cookie: `${f.cookie}, ${f.cookie}` },
    { "X-CSRF-Token": "" },
    { "X-CSRF-Token": `${f.csrf}, ${f.csrf}` },
    { "X-CSRF-Token": "0".repeat(64) },
    { Authorization: "Bearer anything" },
    { "Sec-Fetch-Site": "cross-site" },
    { "Content-Type": "text/plain" },
    { "Content-Type": "application/json, application/json" },
  ];
  for (const headers of variants) {
    const result = await f.call("/api/control/pause", {
      method: "POST",
      headers: { ...f.headers, ...headers },
      body: "{}",
    });
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(result.headers.get("access-control-allow-origin")).toBeNull();
  }
  for (const key of ["Origin", "Cookie", "X-CSRF-Token", "Content-Type"]) {
    const headers: Record<string, string> = { ...f.headers };
    delete headers[key];
    // Request supplies text/plain for string bodies if Content-Type is omitted.
    expect(
      (await f.call("/api/control/pause", { method: "POST", headers, body: "{}" })).status,
    ).toBeGreaterThanOrEqual(400);
  }
  expect(f.mutations()).toBe(0);
});

test("exact methods/routes, bounded JSON, fatal UTF-8 and prototype/extra keys are rejected", async () => {
  const f = await fixture();
  for (const body of [
    "null",
    "[]",
    "{",
    '{"__proto__":{}}',
    '{"constructor":{}}',
    '{"path":"/private"}',
    `{"x":"${"x".repeat(131072)}"}`,
  ]) {
    const response = await f.call("/api/control/pause", {
      method: "POST",
      headers: f.headers,
      body,
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
  }
  const badUtf8 = await f.call("/api/control/pause", {
    method: "POST",
    headers: f.headers,
    body: new Uint8Array([123, 34, 120, 34, 58, 34, 0xc3, 0x28, 34, 125]),
  });
  expect(badUtf8.status).toBe(400);
  for (const method of ["GET", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])
    expect((await f.call("/api/control/pause", { method, headers: f.headers })).status).toBe(405);
  for (const route of [
    "/api/control/pause/",
    "/api/control/pause?x=1",
    "/api/jobs/%2e%2e/retry",
    "/api/jobs/constructor/retry",
    "/api/shell",
    "/api/files/etc/passwd",
  ])
    expect((await f.call(route, { method: "POST", headers: f.headers, body: "{}" })).status).toBe(
      404,
    );
  expect(f.mutations()).toBe(0);
});

test("errors are bounded JSON without exception data, and absent services explicitly return 503", async () => {
  const f = await fixture();
  const result = await f.call(`/api/artifacts/art_${"a".repeat(64)}`, {
    headers: { Cookie: f.cookie },
  });
  expect(result.status).toBe(500);
  expect(await result.json()).toEqual({ error: { code: "internal_error" } });
  const response = await handleConsoleRequest(
    new Request(`${origin}/api/control/pause`, {
      method: "POST",
      headers: { Host: host, ...f.headers },
      body: "{}",
    }),
    43127,
    { sessions: f.options.sessions },
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: { code: "control_unavailable" } });
});

test("T05b status is authenticated, read-only, bounded and reflects persistent control state", async () => {
  const f = await fixture();
  let reads = 0;
  f.options.control.status = () => {
    reads++;
    return { paused: true, active: false, background_error: null };
  };
  expect((await f.call("/api/control/status")).status).toBe(401);
  expect(reads).toBe(0);
  const response = await f.call("/api/control/status", { headers: { Cookie: f.cookie } });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ paused: true, active: false, background_error: null });
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("access-control-allow-origin")).toBeNull();
  for (const method of ["POST", "HEAD", "OPTIONS", "PUT", "DELETE"])
    expect((await f.call("/api/control/status", { method, headers: f.headers })).status).toBe(405);
  f.expire();
  expect((await f.call("/api/control/status", { headers: { Cookie: f.cookie } })).status).toBe(401);
  expect(reads).toBe(1);
  expect(f.mutations()).toBe(0);
});

test("T05b serves only the exact fixed script route with strict same-origin CSP", async () => {
  const f = await fixture();
  const { CONSOLE_SCRIPT } = await import("../../src/local-console/client.ts");
  const response = await f.call("/assets/console.js");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(await response.text()).toBe(CONSOLE_SCRIPT);
  const html = await f.page.text();
  expect(html).toContain('<script src="/assets/console.js" defer></script>');
  for (const headers of [response.headers, f.page.headers]) {
    expect(headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(
      headers
        .get("content-security-policy")
        ?.split(";")
        .map((part) => part.trim())
        .filter((part) => part.startsWith("script-src ")),
    ).toEqual(["script-src 'self'"]);
    expect(headers.get("content-security-policy")).toContain("script-src-attr 'none'");
    expect(headers.get("content-security-policy")).toContain("connect-src 'self'");
    for (const directive of [
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "object-src 'none'",
    ])
      expect(headers.get("content-security-policy")).toContain(directive);
    expect(headers.get("content-security-policy")).not.toContain("unsafe-eval");
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("access-control-allow-origin")).toBeNull();
  }
  for (const method of ["HEAD", "POST", "PUT", "OPTIONS", "DELETE"]) {
    const denied = await f.call("/assets/console.js", { method });
    expect(denied.status).toBe(405);
    expect(denied.headers.get("allow")).toBe("GET");
  }
  for (const route of [
    "/assets/console.js?path=/etc/passwd",
    "/assets/console.js/",
    "/assets/client.js",
    "/assets/%63onsole.js",
    "/assets/console.js.map",
    "/assets/../client.ts",
  ])
    expect((await f.call(route)).status).toBe(404);
  expect(
    (await f.call("/assets/console.js", { headers: { Origin: "https://evil.example" } })).status,
  ).toBe(403);
});

test("operational HTML never reads or embeds domain records or configured paths", async () => {
  const f = await fixture();
  let reads = 0;
  const forbidden = () => {
    reads++;
    throw new Error("must_not_read_domain_on_navigation");
  };
  Object.assign(f.options.control, {
    jobs: forbidden,
    status: forbidden,
    artifact: forbidden,
    judgments: forbidden,
    revisions: forbidden,
  });
  const response = await handleConsoleRequest(
    new Request(origin, { headers: { Host: host } }),
    43127,
    { ...f.options, runtimeDir: "/private/not-a-runtime", sourceDir: "/private/not-a-source" },
  );
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(reads).toBe(0);
  expect(html).not.toContain("/private/");
  expect(html).not.toMatch(/(?:art|ver|jdg|wiki)_[a-f0-9]{8}/);
  expect(html.match(/name="csrf-token"/g)).toHaveLength(1);
});

test("backup routes enforce session, CSRF, Origin, exact methods and empty safe JSON before dispatch", async () => {
  const f = await fixture();
  const { unconfiguredBackupStatus } = await import("../../src/local-console/backup-control.ts");
  let operations = 0;
  Object.defineProperty(f.options.control, "backupControl", {
    value: {
      status: unconfiguredBackupStatus,
      execute() {
        operations++;
        return unconfiguredBackupStatus();
      },
    },
  });
  expect((await f.call("/api/backup/status")).status).toBe(401);
  for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS"])
    expect((await f.call("/api/backup/status", { method, headers: f.headers })).status).toBe(405);
  for (const target of ["internal", "independent"])
    for (const operation of ["create", "verify", "restore-candidate"]) {
      const route = `/api/backup/${target}/${operation}`;
      for (const missing of ["Cookie", "Origin", "X-CSRF-Token", "Content-Type"]) {
        const headers: Record<string, string> = { ...f.headers };
        delete headers[missing];
        expect(
          (await f.call(route, { method: "POST", headers, body: "{}" })).status,
        ).toBeGreaterThanOrEqual(400);
      }
      for (const headers of [
        { Origin: "null" },
        { Origin: "http://evil.invalid" },
        { "X-CSRF-Token": "x" },
        { Cookie: `${f.cookie}; ${f.cookie}` },
        { "Sec-Fetch-Site": "cross-site" },
      ])
        expect(
          (
            await f.call(route, {
              method: "POST",
              headers: { ...f.headers, ...headers },
              body: "{}",
            })
          ).status,
        ).toBeGreaterThanOrEqual(400);
      for (const body of [
        "null",
        "[]",
        "{",
        '{"__proto__":{}}',
        '{"constructor":{}}',
        '{"path":"/private/secret"}',
        '{"manifest":"/private/secret"}',
        '{"target":"independent"}',
        '{"retention":7}',
        '{"fault_domain":"independent_disk"}',
        '{"credentials":"secret"}',
      ])
        expect((await f.call(route, { method: "POST", headers: f.headers, body })).status).toBe(
          400,
        );
      for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"])
        expect((await f.call(route, { method, headers: f.headers })).status).toBe(405);
    }
  expect(operations).toBe(0);
  for (const route of [
    "/api/backup/anything/create",
    "/api/backup/internal/prune",
    "/api/backup/internal/uninstall",
    "/api/backup/internal/create/",
    "/api/backup/internal/create?path=/private",
    "/api/backup/%69nternal/create",
    "/api/backup/internal/restore-candidate/backup-id",
  ])
    expect((await f.call(route, { method: "POST", headers: f.headers, body: "{}" })).status).toBe(
      404,
    );
  const response = await f.call("/api/backup/internal/create", {
    method: "POST",
    headers: f.headers,
    body: "{}",
  });
  expect(response.status).toBe(202);
  expect(response.headers.get("access-control-allow-origin")).toBeNull();
  expect(operations).toBe(1);
  f.expire();
  expect((await f.call("/api/backup/status", { headers: { Cookie: f.cookie } })).status).toBe(401);
});

test("absent backup capability is explicit and stable BackupErrors cannot leak arbitrary messages", async () => {
  const f = await fixture();
  const status = await f.call("/api/backup/status", { headers: { Cookie: f.cookie } });
  expect(await status.json()).toMatchObject({
    internal: { configured: false },
    independent: { configured: false },
  });
  const response = await f.call("/api/backup/independent/create", {
    method: "POST",
    headers: f.headers,
    body: "{}",
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: { code: "backup_unconfigured" } });
  const { apiFailure } = await import("../../src/local-console/api.ts");
  const { BackupError } = await import("../../src/local-console/backup.ts");
  const { BACKUP_ERROR_CODES } = await import("../../src/local-console/backup-control.ts");
  for (const code of BACKUP_ERROR_CODES) {
    const error = new BackupError(code);
    error.message = "/private/credential <script>attack()</script>";
    expect(await apiFailure(error).json()).toEqual({ error: { code } });
  }
  expect(await apiFailure(new BackupError("/private/secret" as "io_error")).json()).toEqual({
    error: { code: "internal_error" },
  });
});

test("inbox routes authenticate reads and fixed scan writes, reject paths, and return promptly", async () => {
  const f = await fixture();
  let scans = 0;
  let reads = 0;
  const id = `inb_${"a".repeat(64)}`;
  const view = {
    items: [],
    scan: {
      configured: false,
      state: "idle",
      last_scan_at: null,
      error_class: null,
      discovered: 0,
      imported: 0,
      unchanged: 0,
      waiting_stable: 0,
      excluded: 0,
      failed: 0,
      issues: [],
    },
  };
  Object.assign(f.options.control, {
    inbox: () => view,
    scanInbox(body: unknown) {
      if (JSON.stringify(body) !== "{}") throw new Error("invalid_input");
      scans++;
      return { accepted: true };
    },
    inboxSource(entry: string) {
      reads++;
      return {
        entry_id: entry,
        source_text: "Synthetic public evidence",
        source_completeness: "unknown",
      };
    },
  });
  for (const route of ["/api/inbox", `/api/inbox/${id}/source`])
    expect((await f.call(route)).status).toBe(401);
  expect(reads).toBe(0);
  expect(await (await f.call("/api/inbox", { headers: { Cookie: f.cookie } })).json()).toEqual(
    view,
  );
  expect((await f.call(`/api/inbox/${id}/source`, { headers: { Cookie: f.cookie } })).status).toBe(
    200,
  );
  expect(reads).toBe(1);
  for (const body of ['{"root":"/private/injected"}', '{"version_ids":[]}'])
    expect(
      (await f.call("/api/inbox/scan", { method: "POST", headers: f.headers, body })).status,
    ).toBe(400);
  expect(scans).toBe(0);
  expect(
    (
      await f.call("/api/inbox/scan", {
        method: "POST",
        headers: { ...f.headers, "X-CSRF-Token": "" },
        body: "{}",
      })
    ).status,
  ).toBe(403);
  const result = await f.call("/api/inbox/scan", {
    method: "POST",
    headers: f.headers,
    body: "{}",
  });
  expect(result.status).toBe(202);
  expect(await result.json()).toEqual({ accepted: true });
  expect(scans).toBe(1);
  expect((await f.call("/api/inbox/scan", { headers: { Cookie: f.cookie } })).status).toBe(405);
  for (const route of [
    "/api/inbox/../../source",
    "/api/inbox/inb_bad/source",
    `/api/inbox/${id}/source?root=x`,
  ])
    expect((await f.call(route, { headers: { Cookie: f.cookie } })).status).toBe(404);
  f.expire();
  expect(
    (await f.call("/api/inbox/scan", { method: "POST", headers: f.headers, body: "{}" })).status,
  ).toBe(401);
  expect(scans).toBe(1);
});

test("article search is read-only over a JSON body: session required, params validated, no GET", async () => {
  const f = await fixture();
  const post = (body: string, headers: Record<string, string> = f.headers) =>
    f.call("/api/articles/search", { method: "POST", headers, body });
  expect(
    (
      await post(JSON.stringify({ q: "ai" }), {
        Origin: origin,
        "Content-Type": "application/json",
      })
    ).status,
  ).toBe(401);
  const ok = await post(JSON.stringify({ q: "ai", limit: "5" }));
  expect(ok.status).toBe(200);
  expect(ok.headers.get("cache-control")).toBe("no-store");
  expect(await ok.json()).toMatchObject({
    schema_version: "brain-article-search/1.0",
    query: { terms: ["ai"], limit: 5 },
    hits: [],
  });
  for (const [body, code] of [
    [{ q: "" }, "invalid_query"],
    [{ q: "ai", from: "bad" }, "invalid_range"],
    [{ q: "ai", limit: "99" }, "invalid_limit"],
    [{ q: "ai", limit: 5 }, "invalid_query"],
    [{ q: "ai", extra: true }, "invalid_input"],
  ] as const) {
    const bad = await post(JSON.stringify(body));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: { code } });
  }
  expect((await f.call("/api/articles/search", { headers: f.headers })).status).toBe(405);
  expect(f.mutations()).toBe(0);
});

test("machine budget and admission controls select a tenant with a body field (the console rejects query strings)", async () => {
  const f = await fixture();
  const user = "11111111-1111-4111-8111-111111111111";
  const post = (route: string, body: object) =>
    f.call(route, { method: "POST", headers: f.headers, body: JSON.stringify(body) });
  expect((await post("/api/control/machine-admission", { stopped: true, user })).status).toBe(200);
  expect(f.received.at(-1)).toEqual({ route: "admission", input: { stopped: true, user } });
  expect(
    (
      await post("/api/control/machine-budget-reconcile", {
        startup: user,
        expected: 0,
        accounted: 0,
        evidence: "proof",
        user,
      })
    ).status,
  ).toBe(200);
  expect(f.received.at(-1)?.input).toMatchObject({ user, evidence: "proof" });
  expect((await post("/api/control/machine-budget-reconcile-request", { user })).status).toBe(200);
  expect(f.received.at(-1)).toEqual({ route: "reconcile-request", input: { user } });
  // A query string never reaches the service.
  const before = f.received.length;
  expect(
    (await post(`/api/control/machine-admission?user=${user}`, { stopped: true })).status,
  ).toBeGreaterThanOrEqual(400);
  expect(f.received.length).toBe(before);
});
