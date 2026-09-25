import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import {
  JEV_EGRESS_CREDENTIAL,
  jevEgressFetch,
  jevEgressStage,
} from "../../src/shadow-review/egress.ts";
import { reviewShadow } from "../../src/shadow-review/jev.ts";

test("Jev egress refuses arbitrary URLs and methods", () => {
  for (const url of [
    "http://169.254.169.254/",
    "https://api.typesafe.ai/v1/systemone?url=x",
    "https://api.deepseek.com/chat/completions",
  ])
    expect(() => jevEgressFetch(url, { method: "POST" }, Date.now() + 1000)).toThrow(
      "dependency_unavailable",
    );
  expect(() =>
    jevEgressFetch("https://api.typesafe.ai/v1/systemone", { method: "GET" }, Date.now() + 1000),
  ).toThrow();
});

test("synthetic Jev wire request crosses Unix relay with no worker credential and validates its receipt", async () => {
  const root = mkdtempSync("/tmp/brain-jev-egress-");
  const child = Bun.spawn(
    [
      "python3",
      "-B",
      "ops/cloud/test_deepseek_egress.py",
      "--serve-synthetic",
      `${root}/test.sock`,
      "jev-shadow",
    ],
    {
      cwd: new URL("../../", import.meta.url).pathname,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const reader = child.stdout.getReader();
  const original = globalThis.fetch;
  let mock: ReturnType<typeof spyOn> | undefined;
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("READY");
    mock = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        (...args: Parameters<typeof original>) => {
          const [url, init] = args;
          expect(String(url)).toBe("http://localhost/v1/systemone");
          expect(new Headers(init?.headers).has("Authorization")).toBe(false);
          expect(init?.redirect).toBe("error");
          return original(url, { ...init, unix: `${root}/test.sock` });
        },
        { preconnect: original.preconnect },
      ),
    );
    const result = await reviewShadow(
      {
        document: "\u0000".repeat(100000),
        primaryModel: "unknown",
        claims: Array.from({ length: 8 }, (_, i) => ({
          id: `c${i}`,
          text: "\u0000".repeat(2000),
          primaryVerdict: null,
        })),
      },
      {
        enabled: true,
        apiKey: JEV_EGRESS_CREDENTIAL,
        receiptsDirectory: `${root}/receipts`,
        beforeDispatch: async () => Object.assign(() => {}, { notAfterMs: Date.now() + 3000 }),
        transport: {
          dispatch: async (url, init, deadline) => {
            const response = await jevEgressFetch(url, init, deadline);
            return { response, stage: jevEgressStage(response) };
          },
        },
      },
    );
    expect(result.status).toBe("complete");
    if (result.status === "complete") {
      expect(result.decisions).toHaveLength(8);
      expect(result.decisions?.[0]?.verdict).toBe("insufficient");
      expect(result.decisions?.[0]?.disagrees).toBeNull();
    }
    expect(await child.exited).toBe(0);
  } finally {
    mock?.mockRestore();
    child.kill();
    await child.exited;
    await reader.cancel();
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test("relay stage defaults to unknown and never infers from HTTP status", () => {
  expect(jevEgressStage(new Response(null, { status: 400 }))).toBe("unknown");
  for (const stage of ["rejected", "dispatched", "unknown"] as const)
    expect(
      jevEgressStage(
        new Response(null, { status: 400, headers: { "X-Osborn-Egress-Stage": stage } }),
      ),
    ).toBe(stage);
});

test("Unix client preserves the grant deadline and strips caller headers", async () => {
  const notAfter = Date.now() + 1000;
  const original = globalThis.fetch;
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_url: unknown, init?: RequestInit) => {
        expect(new Headers(init?.headers).get("X-Osborn-Not-After")).toBe(String(notAfter));
        expect(new Headers(init?.headers).has("Authorization")).toBe(false);
        return new Response(null, {
          status: 400,
          headers: { "X-Osborn-Egress-Stage": "rejected" },
        });
      },
      { preconnect: original.preconnect },
    ),
  );
  try {
    await jevEgressFetch(
      "https://api.typesafe.ai/v1/systemone",
      {
        method: "POST",
        body: "{}",
        headers: { Authorization: "private", "X-Osborn-Not-After": "9999999999999" },
      },
      notAfter,
    );
    expect(() =>
      jevEgressFetch(
        "https://api.typesafe.ai/v1/systemone",
        { method: "POST", body: "{}" },
        Date.now() - 1,
      ),
    ).toThrow();
  } finally {
    mock.mockRestore();
  }
});
