import { readFileSync } from "node:fs";
import { normalizeNFKC } from "../src/recommendation/text.ts";

const path = process.argv[2];
if (!path) throw new Error("supply Unicode 15.1 NormalizationTest.txt");
let rows = 0,
  checks = 0;
for (const line of readFileSync(path, "utf8").split("\n")) {
  const raw = line.split("#")[0]!.trim();
  if (!raw || raw.startsWith("@")) continue;
  const values = raw
    .split(";")
    .slice(0, 5)
    .map((s) =>
      s
        .trim()
        .split(" ")
        .filter(Boolean)
        .map((h) => String.fromCodePoint(Number.parseInt(h, 16)))
        .join(""),
    );
  for (const s of values) {
    if (normalizeNFKC(s) !== values[3])
      throw new Error(`normalization conformance failed row ${rows}`);
    checks++;
  }
  rows++;
}
console.log(JSON.stringify({ unicode: "15.1.0", rows, checks, status: "passed" }));
