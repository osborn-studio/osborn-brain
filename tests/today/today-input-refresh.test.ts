import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { captureText } from "../../src/capture/capture-service.ts";
import {
  createEmptyCanonicalRegistry,
  parseCanonicalId,
} from "../../src/domain/canonical-identity.ts";
import {
  refreshTodayRuntimeInput,
  TodayInputRefreshError,
} from "../../src/today/today-input-refresh.ts";
import type { TodayRuntimeInputFile } from "../../src/today/today-runtime-input.ts";

const temporaryDirectories: string[] = [];
const canonicalId = parseCanonicalId("cnt_01J00000000000000000000021");
const occurredAt = "2026-07-18T12:00:00.000Z";

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), "osborn-today-refresh-test-"));
  temporaryDirectories.push(root);
  const runtimeDirectory = path.join(root, "runtime");
  const captured = await captureText({
    runtimeDirectory,
    text: "Recheck the production dependency before the next release.",
    title: "Dependency decision",
    now: () => occurredAt,
    canonicalIdFactory: () => canonicalId,
  });
  const inputPath = path.join(runtimeDirectory, "today-input.json");
  const input: TodayRuntimeInputFile = {
    schema_version: "osborn-today-runtime-input-v1",
    sourceEventOffset: 0,
    registry: createEmptyCanonicalRegistry(),
    authorizedCanonicalIds: [canonicalId],
    candidates: [
      {
        canonicalId,
        category: "gap",
        kind: "evidence_gap",
        title: "Confirm the dependency decision",
        path: captured.path,
        sensitivity: "internal",
        provenance: [
          {
            sourceEventId: captured.capture_event_id,
            sourceUrl: "capture://brain/dependency-decision",
            capturedAt: occurredAt,
          },
        ],
        detectedAt: occurredAt,
        dueAt: "2026-07-19T12:00:00.000Z",
        actionable: true,
        timeCritical: true,
      },
    ],
    cardBudget: 1,
  };
  await writeFile(inputPath, JSON.stringify(input), { mode: 0o600 });
  return { runtimeDirectory, inputPath, captureEventId: captured.capture_event_id };
}

describe("refreshTodayRuntimeInput", () => {
  it("rebuilds registry and source offset from the authoritative ledger atomically", async () => {
    const target = await workspace();

    const result = await refreshTodayRuntimeInput({
      runtimeDirectory: target.runtimeDirectory,
      inputPath: target.inputPath,
      now: () => "2026-07-18T17:00:00.000Z",
    });
    const refreshed = JSON.parse(await readFile(target.inputPath, "utf8"));

    expect(result).toEqual({ state: "refreshed", sourceEventOffset: 2, candidates: 1 });
    expect(refreshed.sourceEventOffset).toBe(2);
    expect(refreshed.registry.objects[0]).toMatchObject({
      canonicalId,
      lifecycle: "active",
    });
    expect(refreshed.candidates[0].provenance[0].sourceEventId).toBe(target.captureEventId);
  });

  it("fails closed when candidate provenance is absent from the ledger", async () => {
    const target = await workspace();
    const input = JSON.parse(await readFile(target.inputPath, "utf8"));
    input.candidates[0].provenance[0].sourceEventId = "evt_01J00000000000000000000099";
    await writeFile(target.inputPath, JSON.stringify(input), { mode: 0o600 });

    await expect(
      refreshTodayRuntimeInput({
        runtimeDirectory: target.runtimeDirectory,
        inputPath: target.inputPath,
      }),
    ).rejects.toBeInstanceOf(TodayInputRefreshError);
  });
});
