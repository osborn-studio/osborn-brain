import { describe, expect, test } from "bun:test";
import { checkInventory, inventoryTemplate } from "../../src/deployment/inventory.ts";

describe("D0 inventory checklist", () => {
  test("unknown template blocks every field and never authorizes deployment", () => {
    const report = checkInventory(inventoryTemplate());
    expect(report.status).toBe("blocked");
    expect(report.missing).toEqual(Object.keys(inventoryTemplate().facts));
    expect(report.productionAuthorized).toBe(false);
  });
  test("complete synthetic evidence is inventory completeness only", () => {
    const input = inventoryTemplate();
    for (const key of Object.keys(input.facts)) {
      input.facts[key] = { value: "synthetic test observation", evidence: "fixture:observation-1" };
    }
    input.paHosting = "self_managed";
    input.colocationDecision = "same_host";
    const report = checkInventory(input);
    expect(report.status).toBe("inventory_complete");
    expect(report.productionAuthorized).toBe(false);
    expect(report.evidenceVerified).toBe(false);
  });
  test.each(["managed", "unknown"])(
    "%s PA hosting requires a separate host decision",
    (hosting) => {
      const input = inventoryTemplate();
      input.paHosting = hosting;
      input.colocationDecision = "same_host";
      expect(checkInventory(input).blockers).toContain("pa_host_decision_required");
    },
  );
  test("a bare value without evidence remains missing", () => {
    const input = inventoryTemplate();
    input.facts.pa_host = { value: "example", evidence: " " };
    expect(checkInventory(input).missing).toContain("pa_host");
  });
  test("unknown fields and malformed shapes are rejected", () => {
    expect(() => checkInventory({ ...inventoryTemplate(), typo: true })).toThrow();
    expect(() => checkInventory(null)).toThrow();
    const input = inventoryTemplate();
    input.facts.secret = { value: "unrecognized", evidence: "fixture" };
    expect(() => checkInventory(input)).toThrow();
  });
  test("report does not echo operator supplied values or evidence paths", () => {
    const input = inventoryTemplate();
    input.facts.pa_host = { value: "PRIVATE_HOST", evidence: "PRIVATE_PATH" };
    expect(JSON.stringify(checkInventory(input))).not.toContain("PRIVATE");
  });
});

test("enum values must be literal strings", () => {
  expect(() => checkInventory({ ...inventoryTemplate(), paHosting: ["self_managed"] })).toThrow();
  expect(() =>
    checkInventory({ ...inventoryTemplate(), colocationDecision: "same_vpc" }),
  ).toThrow();
});
test("facts enforce the documented character limit", () => {
  const input = inventoryTemplate();
  input.facts.pa_host = { value: "x".repeat(4096), evidence: "fixture" };
  expect(checkInventory(input).missing).not.toContain("pa_host");
  input.facts.pa_host.value += "x";
  expect(() => checkInventory(input)).toThrow();
});
test("invisible-only evidence does not count as present", () => {
  const input = inventoryTemplate();
  input.facts.pa_host = { value: "host", evidence: "\u200B\u0000\u2060\u034F\uFE0F\u3164\u2800" };
  expect(checkInventory(input).missing).toContain("pa_host");
});
