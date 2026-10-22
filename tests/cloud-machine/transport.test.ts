import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  PA_MACHINE_SOCKET,
  paMachineRequest,
  usageDigest,
  validatePaRequest,
  validUsage,
} from "../../src/cloud-machine/transport.ts";

const id = "11111111-1111-4111-8111-111111111111";
const user = "22222222-2222-4222-8222-222222222222";
const reply = (body: unknown, status = 200) =>
  Object.assign(async () => Response.json(body, { status }), {
    preconnect: fetch.preconnect,
  }) as unknown as typeof fetch;

test("PA transport sends only a fixed credential-free Unix capability, with no retries", async () => {
  let calls = 0;
  const fake = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      calls++;
      expect(url).toBe("http://localhost/api/brain-machine-worker");
      expect((init as RequestInit & { unix: string })?.unix).toBe(PA_MACHINE_SOCKET);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).has("Authorization")).toBe(false);
      expect(JSON.parse(String(init?.body))).toEqual({
        action: "claim",
        request_id: id,
        user_id: user,
      });
      return Response.json({ ok: true, user_id: user, job: null });
    },
    { preconnect: fetch.preconnect },
  ) as typeof fetch;
  expect(await paMachineRequest({ action: "claim", request_id: id, user_id: user }, fake)).toEqual({
    ok: true,
    user_id: user,
    job: null,
  });
  expect(calls).toBe(1);
  for (const payload of [
    { action: "enqueue" },
    { action: "feedback", job_id: id },
    { action: "claim", request_id: id }, // protocol 2: user_id is mandatory
    { action: "claim", request_id: id, user_id: user, url: "https://evil.test" },
    { action: "job", job_id: "../secret", user_id: user },
  ])
    await expect(paMachineRequest(payload, fake)).rejects.toThrow("invalid_request");
  expect(calls).toBe(1);
});

test("a response that does not echo the requested user is never accepted", async () => {
  const other = "33333333-3333-4333-8333-333333333333";
  for (const body of [
    { ok: true, user_id: other, job: null },
    { ok: true, job: null },
  ])
    await expect(
      paMachineRequest({ action: "claim", request_id: id, user_id: user }, reply(body)),
    ).rejects.toThrow("response_user_mismatch");
  // The erase listing names no tenant, so nothing is echoed.
  expect(await paMachineRequest({ action: "erase_pending" }, reply({ ok: true, ops: [] }))).toEqual(
    { ok: true, ops: [] },
  );
});

test("known held claims are distinguishable from unknown transport outcomes", async () => {
  let calls = 0;
  const fake = Object.assign(
    async () => {
      calls++;
      return Response.json({ ok: false, code: "BRAIN_SOURCE_OR_GRANT_HELD" }, { status: 409 });
    },
    { preconnect: fetch.preconnect },
  ) as typeof fetch;
  const claim = { action: "claim", request_id: id, user_id: user };
  await expect(paMachineRequest(claim, fake)).rejects.toThrow("BRAIN_SOURCE_OR_GRANT_HELD");
  expect(calls).toBe(1);
  const broken = Object.assign(
    async () => {
      throw new Error("private upstream details");
    },
    { preconnect: fetch.preconnect },
  ) as typeof fetch;
  await expect(paMachineRequest(claim, broken)).rejects.toThrow("transport_outcome_unknown");
  for (const code of ["SPEND_LIMIT", "USAGE_INVALID", "ATTEMPT_MISMATCH", "protocol_required"])
    await expect(paMachineRequest(claim, reply({ ok: false, code }, 409))).rejects.toThrow(code);
  await expect(
    paMachineRequest(claim, reply({ ok: false, code: "weird code!" }, 500)),
  ).rejects.toThrow("pa_unavailable");
});

test("claim may report the configured model; unknown models are rejected before sending", async () => {
  let sent: unknown = null;
  const fake = (async (_url: string, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ ok: true, user_id: user, job: null }));
  }) as unknown as typeof fetch;
  await paMachineRequest(
    { action: "claim", request_id: id, user_id: user, model: "deepseek-v4-pro" },
    fake,
  );
  expect(sent).toEqual({
    action: "claim",
    request_id: id,
    user_id: user,
    model: "deepseek-v4-pro",
  });
  for (const model of ["gpt-x", null, 1])
    await expect(
      paMachineRequest({ action: "claim", request_id: id, user_id: user, model }, fake),
    ).rejects.toThrow("invalid_request");
});

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/pa-protocol2-ops.json", import.meta.url), "utf8"),
) as { valid: Record<string, unknown>[]; invalid: { name: string; body: unknown }[] };

test("protocol 2 operation matrix: the same fixture as the egress relay (ops/cloud/test_deepseek_egress.py)", () => {
  for (const body of fixture.valid) expect(() => validatePaRequest(body)).not.toThrow();
  for (const bad of fixture.invalid) {
    expect(() => validatePaRequest(bad.body as Record<string, unknown>), bad.name).toThrow(
      "invalid_request",
    );
  }
});

test("usage is exact, sums to its total and has a stable independent digest", () => {
  const usage = {
    calls: [
      { input_tokens: 10, output_tokens: 5, cost_micro_cny: 120 },
      { input_tokens: 0, output_tokens: 0, cost_micro_cny: 30 },
    ],
    total_micro_cny: 150,
    basis_version: "366b3185e9b6b621",
  };
  expect(validUsage(usage)).toBe(true);
  expect(validUsage({ ...usage, total_micro_cny: 151 })).toBe(false);
  expect(validUsage({ ...usage, extra: 1 })).toBe(false);
  expect(
    validUsage({ ...usage, calls: [{ input_tokens: 1.5, output_tokens: 0, cost_micro_cny: 0 }] }),
  ).toBe(false);
  // Key order never changes the digest; any value change does.
  const reordered = {
    basis_version: usage.basis_version,
    total_micro_cny: 150,
    calls: usage.calls.map((c) => ({
      cost_micro_cny: c.cost_micro_cny,
      output_tokens: c.output_tokens,
      input_tokens: c.input_tokens,
    })),
  };
  expect(usageDigest(reordered)).toBe(usageDigest(usage));
  expect(usageDigest({ ...usage, basis_version: "other" })).not.toBe(usageDigest(usage));
  expect(usageDigest(usage)).toMatch(/^[a-f0-9]{64}$/);
});
