/** D0 operator evidence checklist. No probes, runtime imports, or deployment authority. */
const fields = [
  "pa_host",
  "pa_region",
  "brain_target_host",
  "brain_target_region",
  "os",
  "architecture",
  "cpu",
  "memory",
  "disk",
  "database",
  "proxy",
  "network",
  "process_manager",
  "domains",
  "pa_cpu_quota",
  "pa_memory_quota",
  "brain_cpu_quota",
  "brain_memory_quota",
  "disk_high_water",
  "queue_high_water",
  "log_retention",
  "pack_limits",
  "concurrency",
  "model_budget",
  "backup_recipient",
  "backup_region",
  "backup_encryption",
  "backup_retention",
  "rpo",
  "rto",
  "capture_cutover_window",
  "responsible_actor",
  "verification_date",
] as const;

type Fact = { value: string; evidence: string } | null;
type Inventory = {
  schemaVersion: "brain-deployment-inventory/1";
  paHosting: string;
  colocationDecision: string;
  facts: Record<string, Fact>;
};

export function inventoryTemplate(): Inventory {
  return {
    schemaVersion: "brain-deployment-inventory/1",
    paHosting: "unknown",
    colocationDecision: "pending",
    facts: Object.fromEntries(fields.map((key) => [key, null])),
  };
}

const distributedFields = [
  "pa_host",
  "pa_region",
  "pa_managed_platform_limits",
  "pa_data_ownership_backup",
  "pa_outbox_delivery",
  "brain_target_host",
  "brain_target_region",
  "brain_os",
  "brain_architecture",
  "brain_cpu",
  "brain_memory",
  "brain_disk",
  "brain_database",
  "brain_proxy",
  "brain_network",
  "brain_process_manager",
  "brain_domains",
  "brain_cpu_quota",
  "brain_memory_quota",
  "brain_disk_high_water",
  "brain_queue_high_water",
  "brain_log_retention",
  "brain_pack_limits",
  "brain_concurrency",
  "brain_model_budget",
  "brain_backup_recipient",
  "brain_backup_region",
  "brain_backup_encryption",
  "brain_backup_retention",
  "brain_rpo",
  "brain_rto",
  "brain_writer_cutover_window",
  "alpha_osanalyst_deployment",
  "alpha_managed_platform_limits",
  "alpha_data_ownership_backup",
  "mac_mini_connector_identity",
  "connector_disk_high_water",
  "connector_queue_high_water",
  "connector_log_retention",
  "connector_recovery_window",
  "connector_route_cutover_window",
  "connector_pa_ingest_auth",
  "connector_offline_replay",
  "pa_brain_transport_auth",
  "pa_alpha_handoff_auth",
  "service_credential_management",
  "cloud_processing_grant",
  "cloud_replication_grant",
  "pa_display_grant",
  "external_model_grant",
  "transport_retry_idempotency",
  "result_feedback_receipts",
  "brain_console_auth",
  "responsible_actor",
  "verification_date",
] as const;

export function distributedInventoryTemplate() {
  return {
    schemaVersion: "brain-deployment-inventory/2" as const,
    topology: "vercel_tencent_mac_mini" as const,
    facts: Object.fromEntries(distributedFields.map((key) => [key, null])) as Record<string, Fact>,
  };
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return (
    Object.keys(value).length === expected.length &&
    expected.every((key) => Object.hasOwn(value, key))
  );
}

function text(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.length <= 4096 &&
    value.replace(/[\p{Cc}\p{Cf}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/gu, "").length > 0
  );
}

type ChecklistReport = {
  schemaVersion: "brain-deployment-checklist-report/1" | "brain-deployment-checklist-report/2";
  status: "blocked" | "inventory_complete";
  missing: string[];
  blockers: string[];
  evidenceVerified: false;
  productionAuthorized: false;
  nextGate: string;
};

export function checkInventory(input: unknown): ChecklistReport {
  if (!object(input)) throw new Error("Invalid deployment inventory shape");
  const distributed = input.schemaVersion === "brain-deployment-inventory/2";
  const validLegacy =
    input.schemaVersion === "brain-deployment-inventory/1" &&
    exactKeys(input, ["schemaVersion", "paHosting", "colocationDecision", "facts"]) &&
    typeof input.paHosting === "string" &&
    ["unknown", "managed", "self_managed"].includes(input.paHosting) &&
    typeof input.colocationDecision === "string" &&
    ["pending", "same_host"].includes(input.colocationDecision);
  const validDistributed =
    distributed &&
    exactKeys(input, ["schemaVersion", "topology", "facts"]) &&
    input.topology === "vercel_tencent_mac_mini";
  const requiredFields = distributed ? distributedFields : fields;
  if (
    (!validLegacy && !validDistributed) ||
    !object(input.facts) ||
    !exactKeys(input.facts, requiredFields)
  ) {
    throw new Error("Invalid deployment inventory shape");
  }
  const missing: string[] = [];
  for (const key of requiredFields) {
    const fact = input.facts[key];
    if (fact === null) {
      missing.push(key);
      continue;
    }
    if (
      !object(fact) ||
      !exactKeys(fact, ["value", "evidence"]) ||
      typeof fact.value !== "string" ||
      typeof fact.evidence !== "string" ||
      fact.value.length > 4096 ||
      fact.evidence.length > 4096
    ) {
      throw new Error(`Invalid inventory fact: ${key}`);
    }
    if (!text(fact.value) || !text(fact.evidence)) missing.push(key);
  }
  const blockers: string[] = [];
  if (missing.length) blockers.push("inventory_evidence_missing");
  if (
    !distributed &&
    (input.paHosting !== "self_managed" || input.colocationDecision !== "same_host")
  ) {
    blockers.push("pa_host_decision_required");
  }
  return {
    schemaVersion: distributed
      ? "brain-deployment-checklist-report/2"
      : "brain-deployment-checklist-report/1",
    status: blockers.length ? "blocked" : "inventory_complete",
    missing,
    blockers,
    evidenceVerified: false as const,
    productionAuthorized: false as const,
    nextGate: distributed
      ? "D0 operator verification; D1 authenticated cross-host transport and Brain adaptation"
      : "D0 operator verification and D0-P host decision; then D1 adaptation",
  };
}
