import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  provisionRealTodayCandidateBatch,
  type RealTodayCandidateBatch,
} from "../../src/today/real-candidate-batch.ts";
import { loadTodayRuntimeInput } from "../../src/today/today-runtime-input.ts";

const temporaryRoot = path.resolve(import.meta.dir, "../../runtime/test-tmp");
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function createFixture(): Promise<{
  root: string;
  vault: string;
  runtime: string;
  batch: RealTodayCandidateBatch;
}> {
  await mkdir(temporaryRoot, { recursive: true });
  const root = await mkdtemp(path.join(temporaryRoot, "real-candidate-batch-"));
  temporaryDirectories.push(root);
  const vault = path.join(root, "vault");
  const runtime = path.join(root, "runtime");
  await mkdir(path.join(vault, "projects"), { recursive: true });
  const reminder = "# Project Alpha\n\n- [ ] Decide the next 90-day milestone.\n";
  const gap = "# Project Beta\n\nThe decision log is empty.\n";
  await writeFile(path.join(vault, "projects/alpha.md"), reminder);
  await writeFile(path.join(vault, "projects/beta.md"), gap);
  const digest = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
  return {
    root,
    vault,
    runtime,
    batch: {
      schemaVersion: "osborn-real-today-candidate-batch-v1",
      batchId: "fixture-2026-07-19",
      cardBudget: 2,
      candidates: [
        {
          key: "alpha-milestone",
          sourcePath: "projects/alpha.md",
          sourceSha256: digest(reminder),
          category: "forgotten",
          title: "Decide Project Alpha's next 90-day milestone",
          evidence: "The active charter explicitly leaves the next 90-day milestone undecided.",
          remindAt: "2026-07-20",
        },
        {
          key: "beta-decision-log",
          sourcePath: "projects/beta.md",
          sourceSha256: digest(gap),
          category: "gap",
          title: "Add one evidenced decision to Project Beta",
          evidence: "The project index states that its decision log is empty.",
        },
      ],
    },
  };
}

describe("real Today candidate batch", () => {
  it("provisions source-hash-pinned candidates idempotently through the authoritative ledger", async () => {
    const fixture = await createFixture();
    const now = "2026-07-19T18:00:00.000Z";
    const first = await provisionRealTodayCandidateBatch({
      runtimeDirectory: fixture.runtime,
      vaultRoot: fixture.vault,
      inputPath: path.join(fixture.runtime, "today-input.json"),
      batch: fixture.batch,
      now: () => now,
    });
    const second = await provisionRealTodayCandidateBatch({
      runtimeDirectory: fixture.runtime,
      vaultRoot: fixture.vault,
      inputPath: path.join(fixture.runtime, "today-input.json"),
      batch: fixture.batch,
      now: () => now,
    });
    const input = await loadTodayRuntimeInput(path.join(fixture.runtime, "today-input.json"), now);

    expect(first).toEqual({ captured: 2, duplicates: 0, totalCandidates: 2, sourceEventOffset: 4 });
    expect(second).toEqual({
      captured: 0,
      duplicates: 2,
      totalCandidates: 2,
      sourceEventOffset: 4,
    });
    expect(input?.cardBudget).toBe(2);
    expect(input?.authorizedCanonicalIds).toHaveLength(2);
    expect(input?.candidates).toHaveLength(2);
    expect(
      input?.candidates.every((candidate) =>
        candidate.provenance[0]?.sourceUrl.startsWith("vault://"),
      ),
    ).toBe(true);
  });

  it("rejects every source before ledger mutation when one pinned hash drifts", async () => {
    const fixture = await createFixture();
    await writeFile(path.join(fixture.vault, "projects/beta.md"), "changed\n");

    expect(
      provisionRealTodayCandidateBatch({
        runtimeDirectory: fixture.runtime,
        vaultRoot: fixture.vault,
        inputPath: path.join(fixture.runtime, "today-input.json"),
        batch: fixture.batch,
        now: () => "2026-07-19T18:00:00.000Z",
      }),
    ).rejects.toThrow("hash");
    expect(await Bun.file(path.join(fixture.runtime, "ledger.sqlite")).exists()).toBe(false);
  });

  it("rejects unrecognized runtime categories and impossible reminder dates before capture", async () => {
    const categoryFixture = await createFixture();
    const invalidCategory = structuredClone(categoryFixture.batch) as unknown as {
      candidates: Array<Record<string, unknown>>;
    };
    if (invalidCategory.candidates[0]) invalidCategory.candidates[0].category = "contradiction";

    expect(
      provisionRealTodayCandidateBatch({
        runtimeDirectory: categoryFixture.runtime,
        vaultRoot: categoryFixture.vault,
        inputPath: path.join(categoryFixture.runtime, "today-input.json"),
        batch: invalidCategory as unknown as RealTodayCandidateBatch,
        now: () => "2026-07-19T18:00:00.000Z",
      }),
    ).rejects.toThrow("entry");
    expect(await Bun.file(path.join(categoryFixture.runtime, "ledger.sqlite")).exists()).toBe(
      false,
    );

    const dateFixture = await createFixture();
    const invalidDate = structuredClone(dateFixture.batch) as unknown as {
      candidates: Array<Record<string, unknown>>;
    };
    if (invalidDate.candidates[0]) invalidDate.candidates[0].remindAt = "2026-99-99";
    expect(
      provisionRealTodayCandidateBatch({
        runtimeDirectory: dateFixture.runtime,
        vaultRoot: dateFixture.vault,
        inputPath: path.join(dateFixture.runtime, "today-input.json"),
        batch: invalidDate as unknown as RealTodayCandidateBatch,
        now: () => "2026-07-19T18:00:00.000Z",
      }),
    ).rejects.toThrow("entry");
    expect(await Bun.file(path.join(dateFixture.runtime, "ledger.sqlite")).exists()).toBe(false);
  });
});
