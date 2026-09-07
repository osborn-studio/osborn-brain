import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  type CanonicalId,
  createCanonicalObject,
  createEmptyCanonicalRegistry,
  parseCanonicalId,
} from "../../src/domain/canonical-identity.ts";
import { generateTodayBrief } from "../../src/today/today-brief.ts";
import {
  loadTodayRuntimeInput,
  TodayRuntimeInputError,
  type TodayRuntimeInputFile,
} from "../../src/today/today-runtime-input.ts";

const temporaryDirectories: string[] = [];
const NOW = "2026-07-18T17:00:00.000Z";
const ID = parseCanonicalId("cnt_01J30000000000000000000001");

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryFile(name = "today-input.json"): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "osborn-today-runtime-input-"));
  temporaryDirectories.push(directory);
  return path.join(directory, name);
}

function inputFile(canonicalId: CanonicalId = ID): TodayRuntimeInputFile {
  const registry = createCanonicalObject(createEmptyCanonicalRegistry(), {
    canonicalId,
    objectType: "decision",
    path: "decisions/real-scope.md",
    slug: "decisions/real-scope",
    occurredAt: "2026-07-17T15:00:00.000Z",
  });
  return {
    schema_version: "osborn-today-runtime-input-v1",
    sourceEventOffset: 80,
    registry,
    authorizedCanonicalIds: [canonicalId],
    candidates: [
      {
        canonicalId,
        category: "contradiction",
        kind: "verified_contradiction",
        title: "A verified scope contradiction needs review",
        path: "decisions/real-scope.md",
        sensitivity: "internal",
        provenance: [
          {
            sourceEventId: "evt_01J30000000000000000000001",
            sourceUrl: "capture://telegram/real-scope",
            capturedAt: "2026-07-17T15:00:00.000Z",
          },
        ],
        detectedAt: "2026-07-18T16:00:00.000Z",
        severity: "high",
        verified: true,
      },
    ],
    cardBudget: 3,
  };
}

describe("Today runtime input", () => {
  it("loads a strict snapshot and injects the trusted runtime clock", async () => {
    const filePath = await temporaryFile();
    await writeFile(filePath, JSON.stringify(inputFile()), { mode: 0o600 });

    const loaded = await loadTodayRuntimeInput(filePath, NOW);
    if (!loaded) throw new Error("Expected Today runtime input to exist.");
    const brief = generateTodayBrief(loaded);

    expect(loaded.now).toBe(NOW);
    expect(brief).toMatchObject({
      state: "brief",
      generated_at: NOW,
      source_event_offset: 80,
      decision: { selected: 1 },
    });
  });

  it("returns null only when the configured input is absent", async () => {
    const filePath = await temporaryFile();

    expect(await loadTodayRuntimeInput(filePath, NOW)).toBeNull();
  });

  it("fails closed for relative paths, symlinks, extra keys, and invalid candidates", async () => {
    const target = await temporaryFile("target.json");
    const link = path.join(path.dirname(target), "link.json");
    await writeFile(target, JSON.stringify(inputFile()), { mode: 0o600 });
    await symlink(target, link);
    const extra = await temporaryFile("extra.json");
    await writeFile(extra, JSON.stringify({ ...inputFile(), now: NOW }), { mode: 0o600 });
    const invalid = await temporaryFile("invalid.json");
    await writeFile(
      invalid,
      JSON.stringify({
        ...inputFile(),
        candidates: [{ ...inputFile().candidates[0], verified: "yes" }],
      }),
      { mode: 0o600 },
    );

    await expect(loadTodayRuntimeInput("runtime/today-input.json", NOW)).rejects.toBeInstanceOf(
      TodayRuntimeInputError,
    );
    await expect(loadTodayRuntimeInput(link, NOW)).rejects.toMatchObject({ code: "unsafe_input" });
    await expect(loadTodayRuntimeInput(extra, NOW)).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(loadTodayRuntimeInput(invalid, NOW)).rejects.toMatchObject({
      code: "invalid_input",
    });
  });
});
