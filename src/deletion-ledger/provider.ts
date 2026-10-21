import { timingSafeEqual } from "node:crypto";
import type { SQL } from "bun";

// Refuse an accidentally privileged deployment credential before serving traffic.
export async function verifyRuntimeRole(
  sql: SQL,
  clientRole = "brain_deletion_client",
  managed = false,
): Promise<void> {
  const rows = await sql`
    SELECT (${managed} AND (r.rolconnlimit<4 OR r.rolconnlimit>8))
      OR NOT EXISTS(SELECT 1 FROM pg_roles allowed WHERE allowed.rolname=${clientRole} AND pg_has_role(current_user,allowed.oid,'USAGE'))
      OR EXISTS(SELECT 1 FROM pg_roles parent WHERE parent.oid<>r.oid AND parent.rolname<>${clientRole} AND pg_has_role(current_user,parent.oid,'MEMBER'))
      OR pg_has_role(current_user,'pg_read_all_stats','USAGE')
      OR pg_has_role(current_user,'pg_monitor','USAGE')
      OR pg_has_role(current_user,'pg_signal_backend','USAGE')
      OR r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
      OR pg_has_role(current_user, c.relowner, 'MEMBER')
      OR pg_has_role(current_user, (SELECT proowner FROM pg_proc WHERE oid='deletion_private.call(jsonb)'::regprocedure), 'MEMBER')
      OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='deletion_private' AND pg_has_role(current_user,p.proowner,'MEMBER'))
      OR has_table_privilege(current_user,'deletion_private.durability','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
      OR has_schema_privilege(current_user,'deletion_private','CREATE')
      OR has_table_privilege(current_user,'deletion_private.tombstone','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
      OR (to_regclass('deletion_private.brain_tombstone') IS NOT NULL
        AND has_table_privilege(current_user,'deletion_private.brain_tombstone','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES'))
      OR has_table_privilege(current_user,'deletion_private.namespace','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES') AS unsafe
    FROM pg_roles r JOIN pg_class c ON c.oid='deletion_private.namespace'::regclass
    WHERE r.rolname=current_user`;
  if (rows.length !== 1 || rows[0].unsafe !== false) throw new Error("Unsafe ledger runtime role");
}

// macOS test fixtures may verify transactions, but are not production durability evidence.
export async function verifyStorageConfig(sql: SQL): Promise<void> {
  const [r] = await sql`SELECT version() AS version, current_setting('wal_sync_method') AS method,
    current_setting('synchronous_standby_names') AS standbys, current_setting('fsync') AS fsync, current_setting('full_page_writes') AS full_page_writes,
    EXISTS(SELECT 1 FROM pg_stat_replication) AS has_replicas,
    pg_is_in_recovery() AS recovery`;
  if (
    r?.fsync !== "on" ||
    r.standbys !== "" ||
    r.has_replicas !== false ||
    r.full_page_writes !== "on" ||
    r.recovery ||
    (r.version.toLowerCase().includes("darwin") && r.method !== "fsync_writethrough")
  ) {
    throw new Error("Ledger storage durability gate closed");
  }
}

export type LedgerStore = (input: Record<string, unknown>) => Promise<unknown>;
export function postgresStore(sql: SQL): LedgerStore {
  return async (input) =>
    sql.begin(async (tx) => {
      await tx`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`;
      await tx`SET LOCAL synchronous_commit = on`;
      await tx`SET LOCAL brain.ledger_expected_mode = 'single_primary'`;
      await tx`SET LOCAL statement_timeout = '2500ms'`;
      await tx`SET LOCAL lock_timeout = '1500ms'`;
      const rows =
        await tx`SELECT deletion_private.call(${JSON.stringify(input)}::text::jsonb) AS receipt`;
      // A statement timeout during COMMIT can cancel replication waiting yet return success.
      await tx`SET LOCAL statement_timeout = 0`;
      return rows[0].receipt;
    }); // begin resolves only after COMMIT succeeds.
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function ledgerHandler(token: string, namespace: string, store: LedgerStore) {
  if (token.length < 32 || !UUID.test(namespace)) throw new Error("Invalid ledger configuration");
  const expected = Buffer.from(`Bearer ${token}`);
  const reply = (body: unknown, status = 200) =>
    Response.json(body, {
      status,
      headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  return async (request: Request): Promise<Response> => {
    const auth = Buffer.from(request.headers.get("authorization") ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected))
      return reply({ error: "UNAUTHORIZED" }, 401);
    if (new URL(request.url).pathname !== "/v1/deletion-ledger" || request.method !== "POST")
      return reply({ error: "NOT_FOUND" }, 404);
    if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
      return reply({ error: "INVALID_REQUEST" }, 400);
    const reader = request.body?.getReader();
    if (!reader) return reply({ error: "INVALID_REQUEST" }, 400);
    let input: Record<string, unknown>;
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      void reader.cancel().catch(() => {});
    }, 2000);
    try {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > 2048) return reply({ error: "TOO_LARGE" }, 413);
        chunks.push(chunk.value);
      }
      if (expired) return reply({ error: "REQUEST_TIMEOUT" }, 408);
      const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value))
        return reply({ error: "INVALID_REQUEST" }, 400);
      input = value;
    } catch {
      return reply({ error: "INVALID_REQUEST" }, 400);
    } finally {
      clearTimeout(timer);
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    // Namespace is pinned independently of database restore, never injected by the server.
    if (input.namespace_id !== namespace) return reply({ error: "RESTORE_GATE_CLOSED" }, 409);
    try {
      return reply(await store(input));
    } catch (error) {
      const code = (error as { errno?: string }).errno;
      if (code === "23505") return reply({ error: "LEDGER_CONFLICT" }, 409);
      if (code === "55000") return reply({ error: "RESTORE_GATE_CLOSED" }, 409);
      if (code === "22023" || code === "22P02") return reply({ error: "INVALID_REQUEST" }, 400);
      return reply({ error: "LEDGER_UNAVAILABLE" }, 503);
    }
  };
}
