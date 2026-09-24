import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { managedStore } from "../../src/deletion-ledger/managed.ts";

function connection(
  options: { reconnect?: boolean; loseNonce?: boolean; conflict?: boolean; stall?: boolean } = {},
) {
  let nonce = "";
  let states = 0;
  let closed = 0;
  let proofs = 0;
  const query = async (parts: TemplateStringsArray, ...values: unknown[]) => {
    const text = parts.join("?");
    if (options.stall) return new Promise<never>(() => {});
    if (text.includes("AS unsafe")) return [{ unsafe: false }];
    if (text.includes("set_config")) {
      nonce = String(values[0]);
      return [];
    }
    if (text.includes("storage_state")) {
      states++;
      return [
        {
          state: {
            mode: "managed_sync",
            backend: options.reconnect && states > 1 ? "new" : "original",
            session: options.loseNonce && states > 1 ? null : nonce,
            lsn: "0/1234",
          },
        },
      ];
    }
    if (text.includes("deletion_private.call")) {
      if (options.conflict) throw Object.assign(new Error("unproven conflict"), { errno: "23505" });
      return [{ receipt: { epoch: 2 } }];
    }
    if (text.includes("storage_proof")) {
      proofs++;
      return [{ proven: true }];
    }
    return [];
  };
  const sql = Object.assign(query, {
    unsafe: async (text: string, ...params: unknown[]) => {
      if (params.length) throw new Error("settings batch must not bind request values");
      return query([text] as unknown as TemplateStringsArray);
    },
    begin: async (fn: (tx: SQL) => Promise<unknown>) => fn(sql as unknown as SQL),
    close: async () => {
      closed++;
    },
  });
  return { sql: sql as unknown as SQL, closed: () => closed, proofs: () => proofs };
}

describe("managed receipt boundary", () => {
  test("only returns after proof and closes its owned connection", async () => {
    const c = connection();
    expect(await managedStore(() => c.sql)({})).toEqual({ epoch: 2 });
    expect(c.proofs()).toBe(1);
    expect(c.closed()).toBeGreaterThan(0);
  });
  test("transparent reconnection or missing session nonce cannot acknowledge", async () => {
    for (const settings of [{ reconnect: true }, { loseNonce: true }]) {
      const c = connection(settings);
      await expect(managedStore(() => c.sql)({})).rejects.toThrow("outcome unknown");
      expect(c.proofs()).toBe(0);
      expect(c.closed()).toBeGreaterThan(0);
    }
  });
  test("unproven conflicts lose their HTTP-409 mapping", async () => {
    const c = connection({ conflict: true });
    try {
      await managedStore(() => c.sql)({});
      throw new Error("unexpected success");
    } catch (e) {
      expect((e as { errno?: string }).errno).toBeUndefined();
      expect(String(e)).toContain("outcome unknown");
    }
  });
  test("hung connections time out; admission caps at four and recovers", async () => {
    const all: ReturnType<typeof connection>[] = [];
    const store = managedStore(() => {
      const c = connection({ stall: true });
      all.push(c);
      return c.sql;
    }, 100);
    const pending = Array.from({ length: 4 }, () => store({}));
    const settled = Promise.allSettled(pending);
    await expect(store({})).rejects.toThrow("busy");
    expect(all.length).toBe(4);
    expect((await settled).every((x) => x.status === "rejected")).toBe(true);
    expect(all.every((c) => c.closed() > 0)).toBe(true);
    await expect(store({})).rejects.toThrow("outcome unknown");
    expect(all.length).toBe(5);
  });
});
