import { expect, test } from "bun:test";
import { ApiError, SessionManager } from "../../src/local-console/api.ts";
import { handleConsoleRequest } from "../../src/local-console/server.ts";
import {
  type BridgeCandidate,
  type BridgeConsolePort,
  createBridgeConsole,
} from "../../src/pa-bridge/console.ts";

const hash = "a".repeat(64);
const mapId = `map_${"b".repeat(64)}`;
const candidateId = "cand_12345678-1234-4234-8234-123456789abc";
const candidate: BridgeCandidate = {
  candidate_id: candidateId,
  question: "离线工程样例能否恢复？",
  text: "<script>throw Error('unsafe')</script>引用正文。",
  content_sha256: hash,
  previous_revision_id: null,
  previous_content_sha256: null,
  claim_refs: [{ claim_id: "claim_1", mapping_id: mapId, quote: "引用正文", start: 3, end: 15 }],
  review_status: "pending",
  validity: "valid",
};
function fixture() {
  const calls: { kind: string; value: unknown }[] = [];
  const port: BridgeConsolePort = {
    status: () => ({
      sources: [
        {
          mapping_id: mapId,
          source_id: "pa_fixture",
          version_id: "v1",
          visible: true,
          reason: "allowed",
        },
      ],
      candidates: [candidate],
      revisions: [],
      external_feedback_count: 5,
      behavior_count: 3,
    }),
    candidate: (id) => {
      calls.push({ kind: "candidate", value: id });
      return candidate;
    },
    source: (id) => {
      calls.push({ kind: "source", value: id });
      return {
        source_ref: { source_id: "pa_fixture" },
        text: "始引用正文末",
        normalized_text_sha256: hash,
      };
    },
    propose: (input) => {
      calls.push({ kind: "propose", value: input });
      return candidate;
    },
    accept: (input) => {
      calls.push({ kind: "accept", value: input });
      return {
        revision_id: "wiki_12345678-1234-4234-8234-123456789abc",
        question: candidate.question,
        text: candidate.text,
        content_sha256: hash,
        evaluation_mode: "baseline",
        exposure_status: "unexposed",
        review_status: "accepted",
        validity: "valid",
      };
    },
  };
  const sessions = new SessionManager();
  const auth = sessions.issue("http://127.0.0.1:43188");
  const options = { sessions, extension: createBridgeConsole(port) };
  function request(path: string, init: RequestInit = {}, authenticated = true) {
    return handleConsoleRequest(
      new Request(`http://127.0.0.1:43188${path}`, {
        ...init,
        headers: {
          host: "127.0.0.1:43188",
          ...(authenticated
            ? { cookie: auth.cookie.split(";")[0] ?? "", "x-csrf-token": auth.csrf }
            : {}),
          ...Object.fromEntries(new Headers(init.headers)),
        },
      }),
      43188,
      options,
    );
  }
  const post = (payload: unknown, headers: Record<string, string> = {}) => ({
    method: "POST",
    headers: { origin: "http://127.0.0.1:43188", "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });
  return { calls, port, options, request, post, sessions };
}
const proposal = {
  idempotency_key: "proposal_1",
  question: candidate.question,
  mapping_ids: [mapId],
  previous_revision_id: null,
  evaluation_period_id: "s2_fixture",
};
const acceptance = {
  idempotency_key: "acceptance_1",
  candidate_id: candidateId,
  expected_content_sha256: hash,
  previous_revision_id: null,
  change_reason: "合成测试：核对引用与恢复设计。",
};

test("bridge is opt-in and serves static CSP-compatible UI without leaking data into HTML", async () => {
  const f = fixture();
  const page = await f.request("/");
  const html = await page.text();
  expect(html).toContain('id="brain-bridge"');
  expect(html).toContain("/assets/extension.js");
  expect(html).not.toContain(candidate.question);
  expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
  const script = await f.request("/assets/extension.js");
  const js = await script.text();
  expect(js).toContain("textContent");
  expect(js).not.toContain("innerHTML");
  expect(js).toContain("TextEncoder");
  expect((await f.request("/assets/extension.js", { method: "POST" })).status).toBe(405);
  const bare = await handleConsoleRequest(
    new Request("http://127.0.0.1:43188/", { headers: { host: "127.0.0.1:43188" } }),
    43188,
    { sessions: new SessionManager() },
  );
  expect(await bare.text()).not.toContain("brain-bridge");
  const absent = await handleConsoleRequest(
    new Request("http://127.0.0.1:43188/api/bridge", { headers: { host: "127.0.0.1:43188" } }),
    43188,
    {},
  );
  expect(absent.status).toBe(404);
});

test("all bridge records require session and exact loopback authority; writes additionally require CSRF", async () => {
  const f = fixture();
  for (const path of [
    "/api/bridge",
    `/api/bridge/sources/${mapId}`,
    `/api/bridge/candidates/${candidateId}`,
  ]) {
    expect((await f.request(path, {}, false)).status).toBe(401);
    expect((await f.request(path)).status).toBe(200);
    expect((await f.request(path, { headers: { origin: "https://example.test" } })).status).toBe(
      403,
    );
    expect((await f.request(path, { headers: { authorization: "Bearer fake" } })).status).toBe(401);
    expect((await f.request(path, { headers: { host: "attacker.test:43188" } })).status).toBe(403);
  }
  expect(
    (await f.request("/api/bridge/candidates", f.post(proposal, { "x-csrf-token": "bad" }))).status,
  ).toBe(403);
  expect((await f.request("/api/bridge/accept", f.post(acceptance), false)).status).toBe(401);
  expect(
    (await f.request("/api/bridge/accept", { method: "POST", body: JSON.stringify(acceptance) }))
      .status,
  ).toBe(403);
  expect(f.calls.some((call) => ["propose", "accept"].includes(call.kind))).toBe(false);
});

test("only explicit validated proposal and acceptance POSTs reach port with immutable version and hash", async () => {
  const f = fixture();
  expect((await f.request("/api/bridge/accept")).status).toBe(405);
  expect((await f.request("/api/bridge/candidates", f.post(proposal))).status).toBe(201);
  expect((await f.request("/api/bridge/accept", f.post(acceptance))).status).toBe(201);
  expect(f.calls).toEqual([
    { kind: "propose", value: proposal },
    { kind: "accept", value: acceptance },
  ]);
  for (const payload of [
    { ...acceptance, actor: "forged" },
    { ...acceptance, expected_content_sha256: "changed" },
    { ...acceptance, previous_revision_id: {} },
    { ...acceptance, change_reason: " " },
  ])
    expect((await f.request("/api/bridge/accept", f.post(payload))).status).toBe(400);
  for (const payload of [
    { ...proposal, mapping_ids: [] },
    { ...proposal, mapping_ids: [mapId, mapId] },
    { ...proposal, mapping_ids: ["../vault"] },
    { ...proposal, question: "x".repeat(4097) },
    { ...proposal, evaluation_period_id: null },
  ])
    expect((await f.request("/api/bridge/candidates", f.post(payload))).status).toBe(400);
  expect(f.calls).toHaveLength(2);
});

test("bridge refuses malformed, encoded and oversized JSON before domain calls and keeps errors bounded", async () => {
  const f = fixture();
  expect(
    (await f.request("/api/bridge/candidates", f.post(proposal, { "content-type": "text/plain" })))
      .status,
  ).toBe(415);
  expect(
    (await f.request("/api/bridge/candidates", f.post(proposal, { "content-encoding": "gzip" })))
      .status,
  ).toBe(415);
  expect(
    (await f.request("/api/bridge/candidates", f.post(proposal, { "content-length": "131073" })))
      .status,
  ).toBe(413);
  expect(
    (await f.request("/api/bridge/candidates", { ...f.post(proposal), body: ' {"broken"' })).status,
  ).toBe(400);
  expect((await f.request("/api/bridge/candidates", f.post([proposal]))).status).toBe(400);
  expect(
    (
      await f.request(
        "/api/bridge/candidates",
        f.post({ ...proposal, question: "x".repeat(131073) }),
      )
    ).status,
  ).toBe(413);
  expect((await f.request("/api/bridge/sources/%2e%2e")).status).toBe(404);
  expect(f.calls).toHaveLength(0);
  f.port.accept = () => {
    throw new ApiError(409, "revision_conflict");
  };
  const conflict = await f.request("/api/bridge/accept", f.post(acceptance));
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ error: { code: "revision_conflict" } });
  f.port.accept = () => {
    throw new Error("/private/credential/path should not escape");
  };
  expect(await (await f.request("/api/bridge/accept", f.post(acceptance))).json()).toEqual({
    error: { code: "internal_error" },
  });
  for (const [code, status] of [
    ["source_access_blocked", 403],
    ["external_processing_denied", 403],
    ["source_identity_conflict", 409],
    ["actor_binding_required", 403],
  ] as const) {
    f.port.accept = () => {
      throw new Error(code);
    };
    const rejected = await f.request("/api/bridge/accept", f.post(acceptance));
    expect(rejected.status).toBe(status);
    expect(await rejected.json()).toEqual({ error: { code } });
  }
});
