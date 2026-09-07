import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseCanonicalId } from "../../src/domain/canonical-identity.ts";
import type { TodayBriefResult } from "../../src/today/today-brief.ts";
import { TodayDeliveryService } from "../../src/today/today-delivery.ts";
import {
  createTodayStateBackup,
  restoreTodayStateBackup,
  TodayStateBackupError,
  verifyTodayStateBackup,
} from "../../src/today/today-state-backup.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function brief(): TodayBriefResult {
  return {
    schema_version: "osborn-today-brief-v1",
    state: "brief",
    cards: [
      {
        card_id: "card_6fa91ccc562fb8262eb5db45c99c306a",
        canonical_id: parseCanonicalId("cnt_01J30000000000000000000001"),
        category: "gap",
        kind: "evidence_gap",
        title: "Back up this genuine Today state",
        path: "decisions/backup.md",
        trigger_at: "2026-07-18T16:30:00.000Z",
        severity: null,
        time_critical: true,
        reason: {
          code: "actionable_evidence_gap",
          detail: "Actionable time-critical gap is due within the UTC seven-day window.",
          priority_tier: 1,
          window_start: "2026-07-18T00:00:00.000Z",
          window_end: "2026-07-25T00:00:00.000Z",
        },
        provenance: [
          {
            source_event_id: "evt_01J30000000000000000000001",
            source_url: "capture://backup/one",
            captured_at: "2026-07-17T16:00:00.000Z",
          },
        ],
        actions: ["open_source", "mark_acted", "snooze", "dismiss"],
      },
    ],
    source_event_offset: 2,
    generated_at: "2026-07-18T17:00:00.000Z",
    empty_message: null,
    decision: {
      budget: 1,
      eligible: 1,
      selected: 1,
      omitted_by_category_limit: {},
      omitted_by_budget: {},
      displacements: [],
    },
  };
}

describe("Today C-09 state backup", () => {
  it("snapshots SQLite safely, verifies hashes, and restores only into an empty target", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "osborn-today-backup-test-"));
    temporaryDirectories.push(root);
    const runtimeDirectory = path.join(root, "runtime");
    const backupRoot = path.join(root, "backups");
    const service = new TodayDeliveryService({
      runtimeDirectory,
      transport: {
        async deliver() {
          return { status: "delivered" as const, messageId: "901" };
        },
      },
      now: () => "2026-07-18T17:00:00.000Z",
    });
    await service.deliver({ brief: brief(), mode: "live" });
    await writeFile(path.join(runtimeDirectory, "today-input.json"), '{"genuine":true}', {
      mode: 0o600,
    });

    const backup = await createTodayStateBackup({
      runtimeDirectory,
      backupRoot,
      now: () => "2026-07-18T20:00:00.000Z",
    });
    const verification = await verifyTodayStateBackup(backup.manifestPath);
    const restoredRuntime = path.join(root, "restored-runtime");
    const restored = await restoreTodayStateBackup({
      manifestPath: backup.manifestPath,
      targetRuntimeDirectory: restoredRuntime,
    });

    expect(backup).toMatchObject({
      verified: true,
      retention: { retained: 1, pruned: 0, skipped: 0 },
    });
    expect(verification).toMatchObject({ valid: true, files: 3 });
    expect(restored).toEqual({ state: "restored", files: 3 });
    expect(await Bun.file(path.join(restoredRuntime, "ledger.sqlite")).exists()).toBe(true);
    expect(await Bun.file(path.join(restoredRuntime, "today-delivery.sqlite")).exists()).toBe(true);
    expect(await readFile(path.join(restoredRuntime, "today-input.json"), "utf8")).toBe(
      '{"genuine":true}',
    );

    await expect(
      restoreTodayStateBackup({
        manifestPath: backup.manifestPath,
        targetRuntimeDirectory: restoredRuntime,
      }),
    ).rejects.toBeInstanceOf(TodayStateBackupError);
  });

  it("detects a tampered backup before recovery", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "osborn-today-backup-test-"));
    temporaryDirectories.push(root);
    const runtimeDirectory = path.join(root, "runtime");
    const backupRoot = path.join(root, "backups");
    await mkdir(runtimeDirectory, { recursive: true });
    await writeFile(path.join(runtimeDirectory, "value-observations.json"), '{"real":true}', {
      mode: 0o600,
    });
    const backup = await createTodayStateBackup({ runtimeDirectory, backupRoot });
    const backupDirectory = path.dirname(backup.manifestPath);
    await writeFile(path.join(backupDirectory, "value-observations.json"), '{"real":false}');

    await expect(verifyTodayStateBackup(backup.manifestPath)).rejects.toBeInstanceOf(
      TodayStateBackupError,
    );
  });

  it("retains the newest verified snapshots and never prunes a damaged backup", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "osborn-today-backup-test-"));
    temporaryDirectories.push(root);
    const runtimeDirectory = path.join(root, "runtime");
    const backupRoot = path.join(root, "backups");
    await mkdir(runtimeDirectory, { recursive: true });
    await writeFile(path.join(runtimeDirectory, "value-observations.json"), '{"real":true}', {
      mode: 0o600,
    });

    const times = [
      "2026-07-15T20:00:00.000Z",
      "2026-07-16T20:00:00.000Z",
      "2026-07-17T20:00:00.000Z",
    ];
    const initial = [];
    for (const capturedAt of times) {
      initial.push(
        await createTodayStateBackup({
          runtimeDirectory,
          backupRoot,
          retainCount: 30,
          now: () => capturedAt,
        }),
      );
    }
    const oldest = initial[0];
    if (!oldest) throw new Error("Expected an oldest backup fixture.");
    await writeFile(
      path.join(path.dirname(oldest.manifestPath), "value-observations.json"),
      '{"real":false}',
    );

    const newest = await createTodayStateBackup({
      runtimeDirectory,
      backupRoot,
      retainCount: 2,
      now: () => "2026-07-18T20:00:00.000Z",
    });

    expect(newest.retention).toEqual({ retained: 2, pruned: 1, skipped: 1 });
    expect((await readdir(backupRoot)).sort()).toEqual([
      "20260715T200000000Z",
      "20260717T200000000Z",
      "20260718T200000000Z",
    ]);
  });
});
