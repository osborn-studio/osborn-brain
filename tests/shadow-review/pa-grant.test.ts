import { expect, test } from "bun:test";
import { hashBytes } from "../../src/capture/local-source.ts";
import type { PaSource } from "../../src/cloud-machine/projection.ts";
import { preparePaJevGrant } from "../../src/shadow-review/pa-grant.ts";

const id = "11111111-1111-4111-8111-111111111111",
  owner = "22222222-2222-4222-8222-222222222222";
const source: PaSource = {
  job_id: id,
  user_id: owner,
  attempt: 1,
  bound: null,
  pins: {
    saved_id: id,
    item_id: id,
    revision_id: id,
    body_hash: hashBytes("Synthetic"),
    capture_epoch: 1,
    workspace_id: null,
  },
  body: "Synthetic",
  model: "deepseek-flash",
  recipe: "pa-brain-machine/1",
  job: {
    id,
    user_id: owner,
    state: "claimed",
    expires_at: "2099-01-01T00:00:00Z",
    revoked_at: null,
  },
};
const reviewInput = {
  document: "Synthetic",
  primaryModel: "unknown",
  claims: [{ id: "c0", text: "A claim", primaryVerdict: null }],
};
function grant() {
  return {
    protocol: "pa-brain-jev-grant/1",
    id,
    job_id: id,
    owner,
    pins: source.pins,
    provider: "typesafe",
    purpose: "evidence_shadow",
    model: "jev-1.13.0",
    expires_at: new Date(Date.now() + 60000).toISOString(),
    checked_at: new Date().toISOString(),
  };
}
test("fresh PA grant is queried every preparation and returned fence rechecks pause", async () => {
  let calls = 0,
    paused = false;
  const prepare = preparePaJevGrant({
    source,
    owner,
    grantId: id,
    assertLive: () => {
      if (paused) throw new Error("paused");
    },
    request: async (body) => {
      calls++;
      expect(body).toEqual({ action: "shadow_check", job_id: id, grant_id: id, user_id: owner });
      return { ok: true, grant: grant() };
    },
  });
  const fence = await prepare(reviewInput);
  fence();
  await prepare(reviewInput);
  expect(calls).toBe(2);
  paused = true;
  expect(fence).toThrow("paused");
});
for (const [key, value] of Object.entries({
  id: owner,
  job_id: owner,
  owner: id,
  purpose: "deepseek",
  provider: "deepseek",
  model: "other",
  protocol: "other",
  expires_at: "2020-01-01",
  checked_at: "2020-01-01",
  pins: { ...source.pins, capture_epoch: 2 },
})) {
  test(`PA grant rejects changed ${key}`, async () => {
    const prepare = preparePaJevGrant({
      source,
      owner,
      grantId: id,
      assertLive: () => {},
      request: async () => ({ ok: true, grant: { ...grant(), [key]: value } }),
    });
    await expect(prepare(reviewInput)).rejects.toThrow("invalid_shadow_grant");
  });
}
test("PA unavailable or revoked is never cached as permission", async () => {
  const prepare = preparePaJevGrant({
    source,
    owner,
    grantId: id,
    assertLive: () => {},
    request: async () => {
      throw new Error("BRAIN_SOURCE_OR_GRANT_HELD");
    },
  });
  await expect(prepare(reviewInput)).rejects.toThrow("BRAIN_SOURCE_OR_GRANT_HELD");
});

test("source grant cannot authorize a different outgoing document", async () => {
  let calls = 0;
  const prepare = preparePaJevGrant({
    source,
    owner,
    grantId: id,
    assertLive: () => {},
    request: async () => {
      calls++;
      return { ok: true, grant: grant() };
    },
  });
  await expect(prepare({ ...reviewInput, document: "Different private source" })).rejects.toThrow(
    "shadow_source_mismatch",
  );
  expect(calls).toBe(0);
});

test("PA grant preparation composes with actual shadow dispatch and denial cleanup", async () => {
  const { mkdtemp, rm, readdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { reviewShadow, MODEL } = await import("../../src/shadow-review/jev.ts");
  const root = await mkdtemp(path.join(tmpdir(), "jev-pa-grant-"));
  let revoked = false,
    calls = 0;
  const beforeDispatch = preparePaJevGrant({
    source,
    owner,
    grantId: id,
    assertLive: () => {},
    request: async () => {
      if (revoked) throw new Error("BRAIN_SOURCE_OR_GRANT_HELD");
      return { ok: true, grant: grant() };
    },
  });
  const fetcher = (async () => {
    calls++;
    return Response.json({
      model: MODEL,
      answers: {
        q0: {
          type: "choice",
          choice: "insufficient",
          confidence: 1,
          probabilities: { supported: 0, contradicted: 0, insufficient: 1 },
        },
      },
    });
  }) as unknown as typeof fetch;
  try {
    const result = await reviewShadow(reviewInput, {
      enabled: true,
      apiKey: "synthetic-key",
      receiptsDirectory: path.join(root, "allowed"),
      beforeDispatch,
      fetch: fetcher,
    });
    expect(result.status).toBe("complete");
    expect(calls).toBe(1);
    revoked = true;
    await expect(
      reviewShadow(reviewInput, {
        enabled: true,
        apiKey: "synthetic-key",
        receiptsDirectory: path.join(root, "denied"),
        beforeDispatch,
        fetch: fetcher,
      }),
    ).rejects.toThrow("Shadow dispatch denied");
    expect(calls).toBe(1);
    expect(await readdir(path.join(root, "denied"))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("PostgreSQL microsecond timestamps and parent-expiry equality are accepted", async () => {
  const postgres = grant();
  postgres.checked_at = postgres.checked_at.replace("Z", "456+00:00");
  postgres.expires_at = source.job.expires_at.replace("Z", ".000000+00:00");
  const prepare = preparePaJevGrant({
    source,
    owner,
    grantId: id,
    assertLive: () => {},
    request: async () => ({ ok: true, grant: postgres }),
  });
  expect(typeof (await prepare(reviewInput))).toBe("function");
});

test("PA fence carries the absolute grant expiry instead of resetting a relay window", async () => {
  const g = grant();
  g.expires_at = new Date(Date.now() + 1000).toISOString();
  const prepare = preparePaJevGrant({
    source,
    owner,
    grantId: id,
    assertLive: () => {},
    request: async () => ({ ok: true, grant: g }),
  });
  const fence = await prepare(reviewInput);
  expect(fence.notAfterMs).toBe(Date.parse(g.expires_at));
});
