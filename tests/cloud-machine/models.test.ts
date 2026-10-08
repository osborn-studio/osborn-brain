// Brain analysis models are one reviewed allow-list (knowledge loop item 10). The TypeScript list,
// the runtime schema and both Python ops modules must agree, so a model cannot be enabled in one
// layer and silently rejected (or accepted) in another.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { BRAIN_MODELS, isBrainModel } from "../../src/cloud-machine/models.ts";

const py = (path: string) => {
  const m = readFileSync(path, "utf8").match(/^MODELS = \(([^)]*)\)/m);
  return m ? [...(m[1] ?? "").matchAll(/["']([^"']+)["']/g)].map((x) => x[1]) : null;
};

test("the TypeScript allow-list matches the schema and the Python ops modules", () => {
  expect([...BRAIN_MODELS]).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
  const schema = readFileSync("config/local-runtime.schema.json", "utf8");
  const enums = [...schema.matchAll(/"enum": \[("deepseek[^\]]*)\]/g)].map((m) =>
    JSON.parse(`[${m[1]}]`),
  );
  expect(enums.length).toBeGreaterThanOrEqual(2);
  for (const e of enums) expect(e).toEqual([...BRAIN_MODELS]);
  expect(py("ops/cloud/configure_machine.py")).toEqual([...BRAIN_MODELS]);
  expect(py("ops/cloud/deepseek-egress.py")).toEqual([...BRAIN_MODELS]);
  expect(isBrainModel("deepseek-v4-pro")).toBe(true);
  expect(isBrainModel("gpt-x")).toBe(false);
  expect(isBrainModel(undefined)).toBe(false);
});
