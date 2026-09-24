import { randomUUID } from "node:crypto";
import type { SQL } from "bun";
import type { ManagedLedgerDiagnostics } from "./diagnostics.ts";
import { type LedgerStore, verifyRuntimeRole } from "./provider.ts";

// Constant-only batch: no request values may be interpolated into unsafe SQL.
// Timeouts also cover nonce/state checks, before the ledger mutation.
const MANAGED_TX_SETTINGS =
  "SET TRANSACTION ISOLATION LEVEL READ COMMITTED; " +
  "SET LOCAL synchronous_commit = on; " +
  "SET LOCAL brain.ledger_expected_mode = 'managed_sync'; " +
  "SET LOCAL statement_timeout = '2500ms'; " +
  "SET LOCAL lock_timeout = '1500ms';";

type StorageState = { mode: string; backend: string; lsn: string; session?: string };
export async function managedState(sql: SQL): Promise<StorageState> {
  const [row] = await sql`SELECT deletion_private.storage_state() AS state`;
  const state = row?.state as StorageState | undefined;
  if (
    state?.mode !== "managed_sync" ||
    typeof state.backend !== "string" ||
    typeof state.lsn !== "string"
  )
    throw new Error("Managed storage gate closed");
  return state;
}

// Each request owns a max:1 SQL instance. Timeout closes only that instance;
// never return a cancelled COMMIT's connection to a shared pool. No hidden retry.
export function managedStore(
  createConnection: () => SQL,
  deadlineMs = 4500,
  diagnostics?: ManagedLedgerDiagnostics,
): LedgerStore {
  if (!Number.isInteger(deadlineMs) || deadlineMs < 100 || deadlineMs > 30000)
    throw new Error("Invalid managed ledger deadline");
  let active = 0;
  return async (input) => {
    if (active >= 4) {
      diagnostics?.noteBusy();
      throw new Error("Managed ledger busy");
    }
    active++;
    const timing = diagnostics?.start();
    let inputRejected = false;
    let sql: SQL | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      sql = createConnection();
      const db = sql;
      let expired = false;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          timing?.finish("deadline");
          reject(new Error("Managed ledger outcome unknown"));
          void db.close({ timeout: 0 }).catch(() => {});
        }, deadlineMs);
      });
      const work = (async () => {
        // Only diagnostic runs explicitly connect to separate startup from role SQL.
        if (timing) await db.connect();
        timing?.move("role");
        await verifyRuntimeRole(db, "brain_deletion_client", true);
        const nonce = randomUUID();
        let before: StorageState | undefined;
        timing?.move("begin");
        const receipt = await db.begin(async (tx) => {
          timing?.move("settings");
          await tx.unsafe(MANAGED_TX_SETTINGS);
          timing?.move("session");
          await tx`SELECT set_config('brain.ledger_session', ${nonce}, false)`;
          timing?.move("state_before");
          const [state] = await tx`SELECT deletion_private.storage_state() AS state`;
          before = state.state;
          if (before?.mode !== "managed_sync" || before.session !== nonce)
            throw new Error("Managed mode mismatch");
          timing?.move("call");
          const rows =
            await tx`SELECT deletion_private.call(${JSON.stringify(input)}::text::jsonb) AS receipt`.catch(
              (error: unknown) => {
                inputRejected = ["22023", "22P02"].includes(
                  (error as { errno?: string }).errno ?? "",
                );
                throw error;
              },
            );
          timing?.move("prepare_commit");
          await tx`SET LOCAL statement_timeout = 0`;
          timing?.move("commit");
          return rows[0].receipt;
        });
        // Captured AFTER COMMIT on the same backend: the target includes its WAL
        // commit record, unlike an LSN captured inside the transaction.
        timing?.move("state_after");
        const after = await managedState(db);
        if (before?.backend !== after.backend || after.session !== nonce)
          throw new Error("Ledger backend changed");
        timing?.move("proof");
        while (!expired) {
          const [proof] =
            await db`SELECT deletion_private.storage_proof(${after.lsn}::pg_lsn, ${after.backend}, ${nonce}) AS proven`;
          if (proof?.proven === true && !expired) return receipt;
          await Bun.sleep(25);
        }
        throw new Error("Managed ledger outcome unknown");
      })();
      const result = await Promise.race([work, deadline]);
      timing?.finish("success");
      return result;
    } catch (error) {
      const invalid =
        inputRejected && ["22023", "22P02"].includes((error as { errno?: string }).errno ?? "");
      timing?.finish(invalid ? "invalid_input" : "error");
      // Conflicts/fences based on unproven DB state must not masquerade as a
      // durable 409. Input errors are independent of replication state.
      if (invalid) throw error;
      throw new Error("Managed ledger unavailable or outcome unknown");
    } finally {
      if (timer) clearTimeout(timer);
      // Closing is a resource bound, not evidence of rollback. Reconcile the same
      // operation_id if the caller lost its response or received a failure.
      try {
        await sql?.close({ timeout: 0 });
      } finally {
        active--;
      }
    }
  };
}
