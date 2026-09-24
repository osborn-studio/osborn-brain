import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { generateValidatorSource } from "../../scripts/build-recommendation-validator.ts";
import { runGoldenFixtures } from "../../src/recommendation/manifest.ts";

test("committed standalone validator matches the schema compiler and golden fixture passes", () => {
  expect(readFileSync("src/recommendation/input-validator.cjs", "utf8")).toBe(
    generateValidatorSource(),
  );
  expect(runGoldenFixtures().selected).toEqual([
    { id: "a", p: "M", c: "U" },
    { id: "b", p: "U", c: "U" },
  ]);
});
