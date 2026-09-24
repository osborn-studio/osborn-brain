import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MODEL, type ReviewInput, reviewShadow } from "../../src/shadow-review/jev.ts";

const dirs: string[] = [];
async function dir() {
  const p = await mkdtemp(path.join(os.tmpdir(), "jev-shadow-"));
  dirs.push(p);
  return p;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
const input: ReviewInput = {
  document: "Synthetic issuer: authorized only; no purchase has occurred.",
  primaryModel: "deepseek-flash",
  claims: [{ id: "claim-1", text: "Purchases have occurred.", primaryVerdict: "supported" }],
};
function answer() {
  return {
    model: MODEL,
    answers: {
      q0: {
        type: "choice",
        choice: "contradicted",
        confidence: 0.9,
        probabilities: { supported: 0.02, contradicted: 0.95, insufficient: 0.03 },
      },
    },
  };
}
function mock(body = answer()) {
  return (async () => Response.json(body)) as unknown as typeof fetch;
}
test("default off: no credential, disk, or network work", async () => {
  const root = await dir();
  let called = false;
  expect(
    await reviewShadow(input, {
      receiptsDirectory: root,
      fetch: (async () => {
        called = true;
        throw new Error();
      }) as unknown as typeof fetch,
    }),
  ).toEqual({ status: "disabled" });
  expect(called).toBe(false);
  expect(await readdir(root)).toEqual([]);
});
test("records disagreement without raw content or credential; replay does not call again", async () => {
  const root = await dir();
  let calls = 0;
  const transport = (async (url: string, init: RequestInit) => {
    calls++;
    expect(url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(init.redirect).toBe("error");
    const body = JSON.parse(init.body as string);
    expect(body.state.document).toBe(input.document);
    expect(JSON.stringify(body)).not.toContain("primaryVerdict");
    expect(JSON.stringify(body)).not.toContain("deepseek-flash");
    return Response.json(answer());
  }) as unknown as typeof fetch;
  const opts = {
    enabled: true,
    apiKey: "test-only-key",
    receiptsDirectory: root,
    fetch: transport,
  };
  const receipt = await reviewShadow(input, opts);
  expect(receipt.status).toBe("complete");
  if (receipt.status === "complete") {
    expect(receipt.decisions?.[0]?.disagrees).toBe(true);
    expect(receipt.mode).toBe("shadow_only");
  }
  if (receipt.status === "disabled") throw new Error("unexpected disabled");
  expect(await reviewShadow(input, opts)).toEqual({ ...receipt, replayed: true });
  expect(calls).toBe(1);
  for (const file of await readdir(root)) {
    const text = await readFile(path.join(root, file), "utf8");
    expect(text).not.toContain(input.document);
    expect(text).not.toContain("test-only-key");
  }
});
test.each([
  "wrong_model",
  "missing_question",
  "extra_question",
  "bad_sum",
  "non_max_choice",
  "bad_confidence",
])("invalid response %s fails closed", async (failure) => {
  const data = answer();
  if (failure === "wrong_model") data.model = "jev-other";
  if (failure === "missing_question") data.answers = {} as typeof data.answers;
  if (failure === "extra_question") Object.assign(data.answers, { q1: data.answers.q0 });
  if (failure === "bad_sum") data.answers.q0.probabilities.supported = 0.6;
  if (failure === "non_max_choice") data.answers.q0.choice = "supported";
  if (failure === "bad_confidence") data.answers.q0.confidence = 5;
  const r = await reviewShadow(input, {
    enabled: true,
    apiKey: "test",
    receiptsDirectory: await dir(),
    fetch: mock(data),
  });
  expect(r.status).toBe("failed");
  expect("decisions" in r).toBe(false);
});
test("timeout, HTTP errors and huge responses produce sanitized durable failures", async () => {
  for (const transport of [
    async () => new Response("secret provider body", { status: 429 }),
    async () => new Response("x".repeat(70_000)),
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("secret failure")), {
          once: true,
        });
      }),
  ]) {
    const root = await dir();
    const opts = {
      enabled: true,
      apiKey: "test",
      receiptsDirectory: root,
      fetch: transport as unknown as typeof fetch,
      timeoutMs: 10,
    };
    const r = await reviewShadow(input, opts);
    expect(r.status).toBe("failed");
    expect(JSON.stringify(r)).not.toContain("secret");
    if (r.status === "disabled") throw new Error("unexpected disabled");
    expect(await reviewShadow(input, { ...opts, fetch: mock() })).toEqual({ ...r, replayed: true });
  }
});
test("pending attempt prevents a concurrent or crashed attempt from spending again", async () => {
  const root = await dir();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = reviewShadow(input, {
    enabled: true,
    apiKey: "test",
    receiptsDirectory: root,
    fetch: (async () => {
      await gate;
      return Response.json(answer());
    }) as unknown as typeof fetch,
  });
  while (!(await readdir(root)).some((p) => p.endsWith(".pending"))) await Bun.sleep(1);
  await expect(
    reviewShadow(input, { enabled: true, apiKey: "test", receiptsDirectory: root, fetch: mock() }),
  ).rejects.toThrow("reserved");
  release?.();
  await first;
});
test("invalid claim batches fail before reservation", async () => {
  for (const altered of [
    { ...input, document: "" },
    { ...input, claims: [input.claims[0], input.claims[0]] },
    { ...input, document: "字".repeat(40_000) },
  ]) {
    const root = await dir();
    await expect(
      reviewShadow(altered as ReviewInput, {
        enabled: true,
        apiKey: "test",
        receiptsDirectory: root,
        fetch: mock(),
      }),
    ).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
  }
});
test("CLI is inert without explicit opt-in", async () => {
  const p = Bun.spawn([process.execPath, "scripts/review-jev-shadow.ts"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await p.exited).toBe(0);
  expect(await new Response(p.stdout).text()).toContain("Disabled");
});

test("tampered cached identity fails without a second request", async () => {
  const root = await dir();
  const opts = { enabled: true, apiKey: "test", receiptsDirectory: root, fetch: mock() };
  const receipt = await reviewShadow(input, opts);
  if (receipt.status !== "complete") throw new Error("expected completion");
  await writeFile(
    path.join(root, `${receipt.requestHash}.provider.json`),
    JSON.stringify({ ...receipt, requestHash: "wrong" }),
  );
  await expect(reviewShadow(input, opts)).rejects.toThrow("Invalid stored");
});

test("changing primary labels, model or local IDs never re-bills identical provider request", async () => {
  const root = await dir();
  let calls = 0;
  const transport = (async () => {
    calls++;
    return Response.json(answer());
  }) as unknown as typeof fetch;
  const opts = { enabled: true, apiKey: "test", receiptsDirectory: root, fetch: transport };
  const first = await reviewShadow(input, opts);
  const changed = {
    ...input,
    primaryModel: "other-model",
    claims: [
      { text: "Purchases have occurred.", id: "other-id", primaryVerdict: "contradicted" as const },
    ],
  };
  const second = await reviewShadow(changed, opts);
  if (first.status !== "complete" || second.status !== "complete")
    throw new Error("completion expected");
  expect(calls).toBe(1);
  expect(second.requestHash).toBe(first.requestHash);
  expect(second.inputHash).not.toBe(first.inputHash);
  expect(second.replayed).toBe(true);
  expect(second.decisions?.[0]?.disagrees).toBe(false);
  expect(second.decisions?.[0]?.claimId).toBe("other-id");
});
test("deadline covers stalled body after headers", async () => {
  const r = await reviewShadow(input, {
    enabled: true,
    apiKey: "test",
    receiptsDirectory: await dir(),
    timeoutMs: 10,
    fetch: (async () =>
      new Response(new ReadableStream({ start() {} }))) as unknown as typeof fetch,
  });
  if (r.status !== "failed") throw new Error("failure expected");
  expect(r.error).toBe("timeout");
});
test("receipt persistence failure warns about attempted request and retains reservation", async () => {
  const root = await dir();
  const transport = (async () => {
    const pending = (await readdir(root)).find((p) => p.endsWith(".pending"));
    if (!pending) throw new Error("missing marker");
    await mkdir(path.join(root, pending.replace(/\.pending$/, ".tmp")));
    return Response.json(answer());
  }) as unknown as typeof fetch;
  await expect(
    reviewShadow(input, {
      enabled: true,
      apiKey: "test",
      receiptsDirectory: root,
      fetch: transport,
    }),
  ).rejects.toThrow("request attempted");
  await expect(
    reviewShadow(input, { enabled: true, apiKey: "test", receiptsDirectory: root, fetch: mock() }),
  ).rejects.toThrow("reserved");
});
test("public directory and malformed timeout are refused before provider use", async () => {
  const root = await dir();
  await chmod(root, 0o755);
  await expect(
    reviewShadow(input, { enabled: true, apiKey: "test", receiptsDirectory: root, fetch: mock() }),
  ).rejects.toThrow("private");
  await chmod(root, 0o700);
  await expect(
    reviewShadow(input, {
      enabled: true,
      apiKey: "test",
      receiptsDirectory: root,
      fetch: mock(),
      timeoutMs: Number.NaN,
    }),
  ).rejects.toThrow("timeout");
  expect(await readdir(root)).toEqual([]);
});
test("CLI rejects typo instead of claiming successful disabled execution", async () => {
  const p = Bun.spawn([process.execPath, "scripts/review-jev-shadow.ts", "--enable-externals"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await p.exited).toBe(2);
});

test("asynchronous grant refusal leaves no provider receipt or pending attempt", async () => {
  const root = await dir();
  let calls = 0;
  await expect(
    reviewShadow(input, {
      enabled: true,
      apiKey: "test-only-key",
      receiptsDirectory: root,
      beforeDispatch: async () => {
        throw new Error("revoked");
      },
      fetch: (async () => {
        calls++;
        return Response.json(answer());
      }) as unknown as typeof fetch,
    }),
  ).rejects.toThrow("Shadow dispatch denied");
  expect(calls).toBe(0);
  expect(await readdir(root)).toEqual([]);
});
test("prepared remote fence runs after async work immediately before local fence and fetch", async () => {
  const root = await dir(),
    events: string[] = [];
  await reviewShadow(input, {
    enabled: true,
    apiKey: "test-only-key",
    receiptsDirectory: root,
    beforeDispatch: async () => {
      await Promise.resolve();
      events.push("prepared");
      return () => {
        events.push("remote-fence");
      };
    },
    onDispatch: () => {
      events.push("local-fence");
    },
    fetch: (async () => {
      events.push("fetch");
      return Response.json(answer());
    }) as unknown as typeof fetch,
  });
  expect(events).toEqual(["prepared", "remote-fence", "local-fence", "fetch"]);
});
test("remote grant timeout cannot later dispatch a provider request", async () => {
  const root = await dir();
  let calls = 0;
  await expect(
    reviewShadow(input, {
      enabled: true,
      apiKey: "test-only-key",
      receiptsDirectory: root,
      timeoutMs: 10,
      beforeDispatch: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return () => {};
      },
      fetch: (async () => {
        calls++;
        return Response.json(answer());
      }) as unknown as typeof fetch,
    }),
  ).rejects.toThrow("Shadow dispatch denied");
  await new Promise((r) => setTimeout(r, 40));
  expect(calls).toBe(0);
  expect(await readdir(root)).toEqual([]);
});
