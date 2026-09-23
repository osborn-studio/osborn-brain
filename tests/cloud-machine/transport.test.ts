import { expect, test } from "bun:test";
import { PA_MACHINE_SOCKET, paMachineRequest } from "../../src/cloud-machine/transport.ts";

const id = "11111111-1111-4111-8111-111111111111";
test("PA transport sends only a fixed credential-free Unix capability, with no retries", async () => {
  let calls = 0;
  const fake = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      calls++;
      expect(url).toBe("http://localhost/api/brain-machine-worker");
      expect((init as RequestInit & { unix: string })?.unix).toBe(PA_MACHINE_SOCKET);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).has("Authorization")).toBe(false);
      expect(JSON.parse(String(init?.body))).toEqual({ action: "claim", request_id: id });
      return Response.json({ ok: true, job: null });
    },
    { preconnect: fetch.preconnect },
  ) as typeof fetch;
  expect(await paMachineRequest({ action: "claim", request_id: id }, fake)).toEqual({
    ok: true,
    job: null,
  });
  expect(calls).toBe(1);
  for (const payload of [
    { action: "enqueue" },
    { action: "feedback", job_id: id },
    { action: "claim", request_id: id, url: "https://evil.test" },
    { action: "job", job_id: "../secret" },
  ])
    await expect(paMachineRequest(payload, fake)).rejects.toThrow("invalid_request");
  expect(calls).toBe(1);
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
  await expect(paMachineRequest({ action: "claim", request_id: id }, fake)).rejects.toThrow(
    "BRAIN_SOURCE_OR_GRANT_HELD",
  );
  expect(calls).toBe(1);
  const broken = Object.assign(
    async () => {
      throw new Error("private upstream details");
    },
    { preconnect: fetch.preconnect },
  ) as typeof fetch;
  await expect(paMachineRequest({ action: "claim", request_id: id }, broken)).rejects.toThrow(
    "transport_outcome_unknown",
  );
});
