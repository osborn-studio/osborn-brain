import { SQL } from "bun";
import { ledgerAdmission, ledgerBindHost } from "./frontdoor.ts";
import { managedState, managedStore } from "./managed.ts";
import {
  ledgerHandler,
  postgresStore,
  verifyRuntimeRole,
  verifyStorageConfig,
} from "./provider.ts";

// Explicit configuration only. Never reuse PA's DATABASE_URL or initialize storage on boot.
const url = process.env.DELETION_LEDGER_DATABASE_URL;
const hostname = ledgerBindHost(process.env.DELETION_LEDGER_NETWORK);
if (!url || !/^postgres(ql)?:\/\//.test(url)) throw new Error("Missing independent PostgreSQL URL");
const endpoint = new URL(url);
const remote = !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
if (remote && endpoint.searchParams.get("sslmode") !== "verify-full")
  throw new Error("Remote ledger database requires verified TLS");
const mode = process.env.DELETION_LEDGER_DURABILITY_MODE ?? "single_primary";
if (mode !== "single_primary" && mode !== "managed_sync")
  throw new Error("Invalid durability mode");
const caPath = process.env.DELETION_LEDGER_CA_FILE;
const ca = caPath ? await Bun.file(caPath).text() : undefined;
const connect = () =>
  new SQL(url, {
    max: mode === "managed_sync" ? 1 : 4,
    connectionTimeout: 3,
    idleTimeout: 20,
    ...(remote
      ? { tls: { rejectUnauthorized: true, serverName: endpoint.hostname, ...(ca ? { ca } : {}) } }
      : {}),
  });
const sql = connect();
try {
  await verifyRuntimeRole(sql, "brain_deletion_client", mode === "managed_sync");
  if (mode === "managed_sync") await managedState(sql);
  else await verifyStorageConfig(sql);
} catch {
  await sql.close({ timeout: 0 });
  throw new Error("Ledger startup gate closed");
}
if (mode === "managed_sync") await sql.close();
const handler = ledgerHandler(
  process.env.DELETION_LEDGER_TOKEN ?? "",
  process.env.DELETION_LEDGER_NAMESPACE ?? "",
  mode === "managed_sync" ? managedStore(connect) : postgresStore(sql),
);
const server = Bun.serve({
  development: false,
  error: () => new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } }),
  hostname,
  port: 43218,
  maxRequestBodySize: 2048,
  fetch: ledgerAdmission(handler),
});
const shutdown = async () => {
  await server.stop();
  await sql.close();
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
