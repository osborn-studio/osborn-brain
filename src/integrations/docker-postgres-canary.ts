import { parse } from "yaml";

export const CANARY_POSTGRES_IMAGE =
  "pgvector/pgvector:pg16@sha256:1d533553fefe4f12e5d80c7b80622ba0c382abb5758856f52983d8789179f0fb";

export function createDockerCanaryProjectName(seed: string): string {
  const normalized = seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  if (!normalized) {
    throw new Error("Docker canary project seed must contain an alphanumeric character");
  }

  return `osborn-brain-canary-${process.pid}-${normalized}`;
}

export function validateDockerCanaryCompose(source: string): string[] {
  let document: unknown;
  try {
    document = parse(source);
  } catch (error) {
    return [`invalid Compose YAML: ${error instanceof Error ? error.message : String(error)}`];
  }

  const root = asRecord(document);
  const services = asRecord(root?.services);
  const postgres = asRecord(services?.postgres);
  const issues: string[] = [];

  if (!root || !services || !postgres) {
    return ["services.postgres is required"];
  }
  if (Object.keys(services).length !== 1) {
    issues.push("only the postgres canary service is allowed");
  }
  if (postgres.image !== CANARY_POSTGRES_IMAGE) {
    issues.push("postgres image must match the pinned digest");
  }

  const rootVolumes = asRecord(root.volumes);
  const serviceVolumes = postgres.volumes;
  if (
    (rootVolumes && Object.keys(rootVolumes).length > 0) ||
    (Array.isArray(serviceVolumes) && serviceVolumes.length > 0) ||
    (asRecord(serviceVolumes) && Object.keys(asRecord(serviceVolumes) ?? {}).length > 0)
  ) {
    issues.push("persistent volumes are forbidden");
  }

  const tmpfs = Array.isArray(postgres.tmpfs) ? postgres.tmpfs : [];
  if (!tmpfs.some((entry) => String(entry).startsWith("/var/lib/postgresql/data"))) {
    issues.push("Postgres data must use disposable tmpfs storage");
  }

  const ports = Array.isArray(postgres.ports) ? postgres.ports.map(String) : [];
  if (
    ports.length !== 1 ||
    !ports[0]?.startsWith("127.0.0.1:") ||
    !ports[0].includes("${OSBORN_BRAIN_CANARY_PORT") ||
    !ports[0].endsWith(":5432")
  ) {
    issues.push("Postgres must expose exactly one required random port on loopback only");
  }

  const healthcheck = asRecord(postgres.healthcheck);
  if (!healthcheck || !Array.isArray(healthcheck.test)) {
    issues.push("Postgres healthcheck is required");
  }

  return issues;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
