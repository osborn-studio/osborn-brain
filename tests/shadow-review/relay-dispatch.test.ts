import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import {
  MODEL,
  reviewShadow,
  ShadowDispatchUnknownError,
  ShadowNotDispatchedError,
  type ShadowTransport,
  ShadowTransportNotDispatchedError,
} from "../../src/shadow-review/jev.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const input = {
  document: "Synthetic source",
  primaryModel: "unknown",
  claims: [{ id: "c", text: "Synthetic claim", primaryVerdict: null }],
};
function options(transport: ShadowTransport) {
  const root = mkdtempSync("/tmp/jev-relay-dispatch-");
  roots.push(root);
  return {
    enabled: true,
    apiKey: "placeholder",
    receiptsDirectory: root,
    transport,
    beforeDispatch: async () => Object.assign(() => {}, { notAfterMs: Date.now() + 2000 }),
  };
}
test("known relay rejection clears only undispatched marker and writes no receipt", async () => {
  const opts = options({
    dispatch: async () => ({ response: new Response(null, { status: 400 }), stage: "rejected" }),
  });
  await expect(reviewShadow(input, opts)).rejects.toBeInstanceOf(ShadowNotDispatchedError);
  expect(readdirSync(opts.receiptsDirectory)).toEqual([]);
});
for (const failure of ["unknown", "missing", "network", "contradictory"]) {
  test(`relay ${failure} retains pending marker and forbids retry`, async () => {
    let calls = 0;
    const opts = options({
      dispatch: async () => {
        calls++;
        if (failure === "network") throw new Error("disconnect");
        return {
          response: new Response(null, { status: failure === "contradictory" ? 200 : 502 }),
          stage: failure === "contradictory" ? "rejected" : (failure as "unknown"),
        };
      },
    });
    await expect(reviewShadow(input, opts)).rejects.toBeInstanceOf(ShadowDispatchUnknownError);
    expect(readdirSync(opts.receiptsDirectory)).toHaveLength(1);
    expect(readdirSync(opts.receiptsDirectory)[0]).toEndWith(".pending");
    await expect(reviewShadow(input, opts)).rejects.toThrow("already reserved");
    expect(calls).toBe(1);
  });
}
test("relay requires an absolute unexpired authorization deadline", async () => {
  let calls = 0;
  const opts = options({
    dispatch: async () => {
      calls++;
      throw new Error();
    },
  });
  for (const value of [undefined, 0, Date.now() - 1, Date.now() + 60000, NaN]) {
    await expect(
      reviewShadow(input, {
        ...opts,
        beforeDispatch: async () =>
          Object.assign(() => {}, value === undefined ? {} : { notAfterMs: value }),
      }),
    ).rejects.toBeInstanceOf(ShadowNotDispatchedError);
  }
  expect(calls).toBe(0);
  expect(readdirSync(opts.receiptsDirectory)).toEqual([]);
});
test("dispatched receipt validates normally and replays without another network request", async () => {
  let calls = 0;
  const expires = Date.now() + 1800;
  const opts = options({
    dispatch: async (_url, _init, deadline) => {
      calls++;
      expect(deadline).toBe(expires);
      return {
        response: Response.json({
          model: MODEL,
          answers: {
            q0: {
              type: "choice",
              choice: "insufficient",
              confidence: 1,
              probabilities: { supported: 0, contradicted: 0, insufficient: 1 },
            },
          },
        }),
        stage: "dispatched",
      };
    },
  });
  opts.beforeDispatch = async () => Object.assign(() => {}, { notAfterMs: expires });
  expect((await reviewShadow(input, opts)).status).toBe("complete");
  expect((await reviewShadow(input, opts)).status).toBe("complete");
  expect(calls).toBe(1);
});

test("invalid success body after dispatched headers is still an unknown outcome", async () => {
  const opts = options({
    dispatch: async () => ({ response: Response.json({ model: "wrong" }), stage: "dispatched" }),
  });
  await expect(reviewShadow(input, opts)).rejects.toBeInstanceOf(ShadowDispatchUnknownError);
  expect(readdirSync(opts.receiptsDirectory)).toHaveLength(1);
  expect(readdirSync(opts.receiptsDirectory)[0]).toEndWith(".pending");
});

test("trusted pre-send transport failure releases only this reservation", async () => {
  const opts = options({
    dispatch: async () => {
      throw new ShadowTransportNotDispatchedError("no socket request");
    },
  });
  await expect(reviewShadow(input, opts)).rejects.toBeInstanceOf(ShadowNotDispatchedError);
  expect(readdirSync(opts.receiptsDirectory)).toEqual([]);
});
