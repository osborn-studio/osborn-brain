import { expect, test } from "bun:test";
import {
  checkInventory,
  distributedInventoryTemplate,
  inventoryTemplate,
} from "../../src/deployment/inventory.ts";

test("approved distributed topology does not require moving managed PA", () => {
  const input = distributedInventoryTemplate();
  for (const key of Object.keys(input.facts))
    input.facts[key] = { value: "synthetic", evidence: "fixture:only" };
  const report = checkInventory(input);
  expect(report.status).toBe("inventory_complete");
  expect(report.schemaVersion).toBe("brain-deployment-checklist-report/2");
  expect(report.blockers).not.toContain("pa_host_decision_required");
  expect(report.productionAuthorized).toBe(false);
  expect(report.evidenceVerified).toBe(false);
});
test("approved topology does not fabricate implementation or transport evidence", () => {
  const input = distributedInventoryTemplate();
  const report = checkInventory(input);
  expect(report.status).toBe("blocked");
  expect(report.missing).toContain("pa_brain_transport_auth");
  expect(report.missing).toContain("cloud_processing_grant");
  expect(report.missing).toContain("mac_mini_connector_identity");
  expect(report.missing).toContain("alpha_osanalyst_deployment");
  expect(report.missing).toEqual(Object.keys(input.facts));
  expect(report.blockers).toEqual(["inventory_evidence_missing"]);
  expect(Object.values(input.facts).every((fact) => fact === null)).toBe(true);
});
test("legacy managed PA remains blocked under the old same-host contract", () => {
  const input = inventoryTemplate();
  input.paHosting = "managed";
  input.colocationDecision = "same_host";
  expect(checkInventory(input).blockers).toContain("pa_host_decision_required");
});
test("schemas cannot be mixed or silently upgraded", () => {
  expect(() =>
    checkInventory({ ...distributedInventoryTemplate(), colocationDecision: "same_host" }),
  ).toThrow();
  expect(() =>
    checkInventory({ ...inventoryTemplate(), schemaVersion: "brain-deployment-inventory/2" }),
  ).toThrow();
  expect(() =>
    checkInventory({ ...distributedInventoryTemplate(), topology: "same_vpc" }),
  ).toThrow();
});
test("v2 assigns resources and recovery to the right component", () => {
  const facts = distributedInventoryTemplate().facts;
  for (const key of [
    "brain_disk",
    "brain_backup_region",
    "brain_rpo",
    "brain_writer_cutover_window",
    "connector_route_cutover_window",
    "cloud_replication_grant",
    "pa_display_grant",
    "external_model_grant",
    "connector_disk_high_water",
    "connector_queue_high_water",
    "pa_data_ownership_backup",
    "alpha_data_ownership_backup",
    "connector_pa_ingest_auth",
    "pa_alpha_handoff_auth",
    "pa_outbox_delivery",
    "service_credential_management",
  ]) {
    expect(Object.hasOwn(facts, key)).toBe(true);
  }
  expect(Object.hasOwn(facts, "disk")).toBe(false);
  expect(Object.hasOwn(facts, "rpo")).toBe(false);
});
test("facts from different versions cannot satisfy one another", () => {
  expect(() =>
    checkInventory({ ...distributedInventoryTemplate(), facts: inventoryTemplate().facts }),
  ).toThrow();
  expect(() =>
    checkInventory({ ...inventoryTemplate(), facts: distributedInventoryTemplate().facts }),
  ).toThrow();
});
