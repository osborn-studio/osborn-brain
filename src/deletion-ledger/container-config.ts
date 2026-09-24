export function containerConfig(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid container ledger configuration");
  const config = value as Record<string, unknown>;
  const keys = ["databaseUrl", "token", "namespace"];
  if (
    Object.keys(config).length !== keys.length ||
    keys.some((key) => typeof config[key] !== "string" || !config[key])
  )
    throw new Error("Invalid container ledger configuration");
  return {
    DELETION_LEDGER_DATABASE_URL: config.databaseUrl as string,
    DELETION_LEDGER_TOKEN: config.token as string,
    DELETION_LEDGER_NAMESPACE: config.namespace as string,
    DELETION_LEDGER_NETWORK: "container",
    DELETION_LEDGER_DURABILITY_MODE: "managed_sync",
    DELETION_LEDGER_CA_FILE: "/app/ca.pem",
  };
}
