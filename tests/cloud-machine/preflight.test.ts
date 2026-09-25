import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { planMachineBatch } from "../../src/cloud-machine/preflight.ts";

const fixture = (body = "Synthetic original") => ({
  saved_id: randomUUID(),
  body,
  body_hash: createHash("sha256").update(body).digest("hex"),
  eligible: true,
  has_existing_job: false,
});
test("batch preflight distinguishes existing, duplicate, missing and invalid source without retaining text", () => {
  const first = fixture();
  const invalid = fixture(
    "Text\n<!-- BATCH-20-ENTITIES-START -->\nGenerated\n<!-- BATCH-20-ENTITIES-END -->\nMore original",
  );
  const rows = planMachineBatch([
    first,
    first,
    { ...fixture(), has_existing_job: true },
    { ...fixture(), body: null },
    invalid,
    { ...fixture(), body_hash: "bad" },
  ]);
  expect(rows.map((r) => r.state)).toEqual([
    "candidate",
    "duplicate",
    "existing_job",
    "missing_body",
    "source_boundary",
    "source_conflict",
  ]);
  expect(JSON.stringify(rows)).not.toContain("Synthetic original");
});
test("thousand unique candidates are deterministic, source-preserving and bounded", () => {
  const inputs = Array.from({ length: 1000 }, () => fixture());
  const before = JSON.stringify(inputs);
  expect(planMachineBatch(inputs).filter((r) => r.state === "candidate")).toHaveLength(1000);
  expect(JSON.stringify(inputs)).toBe(before);
  expect(() => planMachineBatch(Array(2001).fill(inputs[0]))).toThrow("invalid_batch");
});
