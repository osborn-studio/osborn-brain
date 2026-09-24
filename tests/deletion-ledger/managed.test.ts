import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { ManagedLedgerDiagnostics } from "../../src/deletion-ledger/diagnostics.ts";
import { managedStore } from "../../src/deletion-ledger/managed.ts";

function connection(
  options: {
    reconnect?: boolean;
    loseNonce?: boolean;
    conflict?: boolean;
    invalid?: boolean;
    proofErrno?: string;
    stall?: boolean;
  } = {},
) {
  let nonce = "";
  let states = 0;
  let closed = 0;
  let proofs = 0;
  let connected = 0;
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
      if (options.invalid)
        throw Object.assign(new Error("PRIVATE_INPUT_ERROR"), { errno: "22023" });
      if (options.conflict) throw Object.assign(new Error("unproven conflict"), { errno: "23505" });
      return [{ receipt: { epoch: 2 } }];
    }
    if (text.includes("storage_proof")) {
      if (options.proofErrno)
        throw Object.assign(new Error("PRIVATE_PROOF_ERROR"), { errno: options.proofErrno });
      proofs++;
      return [{ proven: true }];
    }
    return [];
  };
  const sql = Object.assign(query, {
    connect: async () => {
      connected++;
      return sql as unknown as SQL;
    },
    unsafe: async (text: string, ...params: unknown[]) => {
      if (params.length) throw new Error("settings batch must not bind request values");
      return query([text] as unknown as TemplateStringsArray);
    },
    begin: async (fn: (tx: SQL) => Promise<unknown>) => fn(sql as unknown as SQL),
    close: async () => {
      closed++;
    },
  });
  return {
    sql: sql as unknown as SQL,
    closed: () => closed,
    connected: () => connected,
    proofs: () => proofs,
  };
}

describe("managed receipt boundary", () => {
  test("only returns after proof and closes its owned connection", async () => {
    const c = connection();
    expect(await managedStore(() => c.sql)({})).toEqual({ epoch: 2 });
    expect(c.proofs()).toBe(1);
    expect(c.connected()).toBe(0);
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

test("diagnostics capture deadlines once without payload or error data", async () => {
  const diagnostics = new ManagedLedgerDiagnostics(1);
  const c = connection({ stall: true });
  await expect(
    managedStore(() => c.sql, 100, diagnostics)({ secret: "DO_NOT_LOG" }),
  ).rejects.toThrow();
  const samples = diagnostics.drain();
  expect(samples).toHaveLength(1);
  if (!samples[0]) throw new Error("missing timing sample");
  expect(samples[0].outcome).toBe("deadline");
  expect(samples[0].terminal_phase).toBe("role");
  expect(JSON.stringify(samples)).not.toContain("DO_NOT_LOG");
  expect(diagnostics.drain()).toHaveLength(0);
  const healthy = connection();
  const store = managedStore(() => healthy.sql, 1000, diagnostics);
  await store({});
  await store({});
  expect(diagnostics.drain()).toHaveLength(1);
  expect(diagnostics.counters.evicted).toBe(1);
});
test("finished diagnostic samples do not change after late work", () => {
  const diagnostics = new ManagedLedgerDiagnostics();
  const timing = diagnostics.start();
  timing.move("commit");
  timing.finish("deadline");
  const samples = diagnostics.drain();
  const before = JSON.stringify(samples);
  timing.move("proof");
  timing.finish("success");
  expect(JSON.stringify(samples)).toBe(before);
  expect(diagnostics.drain()).toHaveLength(0);
});

test("healthy and error diagnostics exclude payloads and count admitted samples", async () => {
  for (const conflict of [false, true]) {
    const c = connection({ conflict });
    const d = new ManagedLedgerDiagnostics();
    const store = managedStore(() => c.sql, 1000, d);
    try {
      await store({ secret: "PRIVATE_SENTINEL" });
    } catch {
      if (!conflict) throw new Error("healthy failed");
    }
    const [sample] = d.drain();
    if (!sample) throw new Error("missing timing sample");
    expect(sample.outcome).toBe(conflict ? "error" : "success");
    expect(sample.terminal_phase).toBe(conflict ? "call" : "proof");
    expect(c.connected()).toBe(1);
    expect(sample.phase_ms.call).toBeDefined();
    if (!conflict) {
      expect(sample.phase_ms.commit).toBeDefined();
      expect(sample.phase_ms.proof).toBeDefined();
    }
    expect(
      Math.abs(sample.elapsed_ms - Object.values(sample.phase_ms).reduce((a, b) => a + b, 0)),
    ).toBeLessThanOrEqual(11);
    expect(JSON.stringify(sample)).not.toContain("PRIVATE_SENTINEL");
    expect(Object.isFrozen(sample.phase_ms)).toBe(true);
  }
});

test("diagnostics distinguish invalid inputs and account for busy admission", async () => {
  const d = new ManagedLedgerDiagnostics();
  const invalid = connection({ invalid: true });
  await expect(managedStore(() => invalid.sql, 1000, d)({})).rejects.toMatchObject({
    errno: "22023",
  });
  const [sample] = d.drain();
  if (!sample) throw new Error("missing timing sample");
  expect(sample.outcome).toBe("invalid_input");
  expect(JSON.stringify(sample)).not.toContain("PRIVATE_INPUT_ERROR");
  const stalled = connection({ stall: true });
  const store = managedStore(() => stalled.sql, 100, d);
  const pending = Promise.allSettled(Array.from({ length: 4 }, () => store({})));
  await expect(store({})).rejects.toThrow("busy");
  expect(d.counters.rejected_busy).toBe(1);
  await pending;
  expect(d.drain()).toHaveLength(4);
});

test("postcommit SQLSTATEs never masquerade as rejected input", async () => {
  for (const errno of ["22023", "22P02"]) {
    for (const d of [undefined, new ManagedLedgerDiagnostics()]) {
      const c = connection({ proofErrno: errno });
      try {
        await managedStore(() => c.sql, 1000, d)({});
        throw new Error("unexpected success");
      } catch (error) {
        expect((error as { errno?: string }).errno).toBeUndefined();
        expect(String(error)).toContain("outcome unknown");
      }
      if (d) {
        const [s] = d.drain();
        if (!s) throw new Error("missing timing");
        expect(s.outcome).toBe("error");
        expect(s.terminal_phase).toBe("proof");
        expect(JSON.stringify(s)).not.toContain("PRIVATE_PROOF_ERROR");
      }
    }
  }
});
