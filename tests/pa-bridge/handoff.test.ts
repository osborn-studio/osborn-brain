import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseStrict, sha256 } from "../../src/pa-bridge/contracts.ts";
import {
  requireDailyBaseline,
  verifyResultPackDirectory,
} from "../../src/pa-bridge/result-pack.ts";

const root = path.resolve(import.meta.dir, "../../docs/handoffs/pa-brain-s2/golden");
test("published S2 golden retains its frozen bytes and clean source provenance", () => {
  const bytes = readFileSync(path.join(root, "FREEZE.json"));
  expect(sha256(bytes)).toBe("c6b30f2b15f4aad020a957d88c620089f8235d251ffa2ee6f37fc35d7efa56f8");
  const freeze = parseStrict(bytes) as {
    source_commit: string;
    source_tree_dirty: boolean;
    files: { path: string; sha256: string; size_bytes: number }[];
  };
  expect(freeze.source_commit).toBe("2be3832d8298d0c237f38c2818e10a10b98ad696");
  expect(freeze.source_tree_dirty).toBe(false);
  for (const entry of freeze.files) {
    expect(entry.path).not.toContain("..");
    expect(path.isAbsolute(entry.path)).toBe(false);
    const payload = readFileSync(path.join(root, entry.path));
    expect(payload.length).toBe(entry.size_bytes);
    expect(sha256(payload)).toBe(entry.sha256);
  }
});

test("published S2 result pack verifies independently but cannot become a daily baseline", async () => {
  const pack = await verifyResultPackDirectory(path.join(root, "result-pack"));
  expect(pack.manifest.producer_commit).toBe("2be3832d8298d0c237f38c2818e10a10b98ad696");
  expect(pack.manifest.payload_digest).toBe(
    "aef6e5a6689ac62924ba2c2527f65107954fb471cf78aaa732653bf3a96cdf0c",
  );
  expect(pack.result.evaluation_mode).toBe("fixture");
  expect(pack.displayText).toBeNull();
  expect(() =>
    requireDailyBaseline(pack, {
      ownerScope: pack.result.owner_scope,
      now: new Date("2026-09-22T12:00:00Z"),
      trustedDisplayConfigs: [],
    }),
  ).toThrow("not_daily_baseline");
});
