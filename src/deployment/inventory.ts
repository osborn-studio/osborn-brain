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
  schemaVersion: "brain-deployment-checklist-report/1";
  status: "blocked" | "inventory_complete";
  missing: string[];
  blockers: string[];
  evidenceVerified: false;
  productionAuthorized: false;
  nextGate: string;
};

export function checkInventory(input: unknown): ChecklistReport {
  if (
    !object(input) ||
    !exactKeys(input, ["schemaVersion", "paHosting", "colocationDecision", "facts"]) ||
    input.schemaVersion !== "brain-deployment-inventory/1" ||
    typeof input.paHosting !== "string" ||
    !["unknown", "managed", "self_managed"].includes(input.paHosting) ||
    typeof input.colocationDecision !== "string" ||
    !["pending", "same_host"].includes(input.colocationDecision) ||
    !object(input.facts) ||
    !exactKeys(input.facts, fields)
  ) {
    throw new Error("Invalid deployment inventory shape");
  }
  const missing: string[] = [];
  for (const key of fields) {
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
  if (input.paHosting !== "self_managed" || input.colocationDecision !== "same_host") {
    blockers.push("pa_host_decision_required");
  }
  return {
    schemaVersion: "brain-deployment-checklist-report/1",
    status: blockers.length ? "blocked" : "inventory_complete",
    missing,
    blockers,
    evidenceVerified: false as const,
    productionAuthorized: false as const,
    nextGate: "D0 operator verification and D0-P host decision; then D1 adaptation",
  };
}
