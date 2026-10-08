import { expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { deepSeekEgressFetch } from "../../src/local-console/deepseek-egress.ts";
import { DeepSeekProvider } from "../../src/local-console/deepseek-provider.ts";

test("fixed egress refuses arbitrary destinations and methods before connecting", () => {
  expect(() => deepSeekEgressFetch("http://169.254.169.254/", { method: "POST" })).toThrow();
  expect(() =>
    deepSeekEgressFetch("https://api.deepseek.com/chat/completions", { method: "GET" }),
  ).toThrow();
});

test("real Bun provider framing crosses a Unix HTTP relay without exposing its token", async () => {
  const root = mkdtempSync("/tmp/brain-egress-test-");
  const child = Bun.spawn(
    [
      "python3",
      "-B",
      "ops/cloud/test_deepseek_egress.py",
      "--serve-synthetic",
      `${root}/test.sock`,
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
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("READY");
    mock = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        (...args: Parameters<typeof original>) => {
          const [url, init] = args;
          expect(String(url)).toBe("http://localhost/chat/completions");
          expect(new Headers(init?.headers).has("Authorization")).toBe(false);
          return original(url, { ...init, unix: `${root}/test.sock` });
        },
        { preconnect: original.preconnect },
      ),
    );
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["answer"],
      properties: { answer: { type: "string" } },
    };
    const provider = new DeepSeekProvider({
      apiKey: "synthetic-worker-token",
      outputSchemas: { score: schema, curate: schema, synthesize: schema },
      fetch: deepSeekEgressFetch,
    });
    const result = await provider.execute(
      {
        operation: "score",
        run_id: "run_test",
        trace_id: "trc_test",
        canonical_id: "cnt_01J00000000000000000000000",
        version_id: "ver_00000000-0000-4000-8000-000000000001",
        prompt: "synthetic",
        input_hash: createHash("sha256").update("synthetic").digest("hex"),
        policy: { sensitivity: "public", provider_policy: "cloud_allowed" },
        redactionApplied: false,
        maxBudgetUsd: 1,
        model: "deepseek-flash",
      },
      { onDispatch() {} },
    );
    expect(result.envelope.status).toBe("succeeded");
    expect(result.envelope.output).toEqual({ answer: "ok" });
    expect(await child.exited).toBe(0);
  } finally {
    mock?.mockRestore();
    child.kill();
    await child.exited;
    await reader.cancel();
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("Unix relay enforces peer, framing, credential and fixed upstream boundaries", () => {
  const result = spawnSync(
    "python3",
    ["-B", "-m", "unittest", "discover", "-s", "ops/cloud", "-p", "test_*.py"],
    {
      cwd: new URL("../../", import.meta.url),
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toMatch(/Ran \d+ tests/);
  // The whole ops/cloud discovery runs here (now including bootstrap_host); shared CI runners
  // have taken over 6 s for it, so bun's default 5 s per-test limit is too tight.
}, 30_000);
