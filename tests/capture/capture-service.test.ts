import { afterEach, describe, expect, it } from "bun:test";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { CaptureValidationError, captureText } from "../../src/capture/capture-service.ts";
import { parseCanonicalId } from "../../src/domain/canonical-identity.ts";
import { SQLiteEventLedger } from "../../src/storage/sqlite-event-ledger.ts";

const CANONICAL_ID = parseCanonicalId("cnt_01J00000000000000000000010");
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function createRuntimePath(): Promise<string> {
  const parent = await mkdtemp(path.join(tmpdir(), "osborn-capture-test-"));
  temporaryDirectories.push(parent);
  return path.join(parent, "runtime");
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

describe("captureText", () => {
  it("flows through ledger, registry, and Markdown with an idempotent duplicate", async () => {
    const runtimeDirectory = await createRuntimePath();
    const options = {
      runtimeDirectory,
      text: "Use the event ledger as the only lifecycle authority.",
      title: "Ledger authority",
      sensitivity: "internal" as const,
      idempotencyKey: "capture:test:ledger-authority",
      now: () => "2026-07-18T12:00:00.000Z",
      canonicalIdFactory: () => CANONICAL_ID,
    };

    const first = await captureText(options);
    const duplicate = await captureText(options);

    expect(first).toMatchObject({
      status: "captured",
      canonical_id: CANONICAL_ID,
      sensitivity: "internal",
      source_event_offset: 2,
    });
    expect(duplicate).toEqual({ ...first, status: "duplicate" });
    const ledger = new SQLiteEventLedger({ path: path.join(runtimeDirectory, "ledger.sqlite") });
    expect(await ledger.getHead()).toEqual({ event_count: 2, last_offset: 2 });
    ledger.close();
    const markdown = await readFile(path.join(runtimeDirectory, "markdown", first.path), "utf8");
    expect(markdown).toContain('sensitivity: "internal"');
    expect(markdown).not.toContain('sensitivity: "public"');
    expect(markdown).toContain("Use the event ledger as the only lifecycle authority.");
  });

  it("rejects empty, restricted, and secret-like input before creating runtime state", async () => {
    const runtimeDirectory = await createRuntimePath();
    const base = {
      runtimeDirectory,
      sensitivity: "internal" as const,
      now: () => "2026-07-18T12:00:00.000Z",
      canonicalIdFactory: () => CANONICAL_ID,
    };

    await expect(captureText({ ...base, text: "   " })).rejects.toBeInstanceOf(
      CaptureValidationError,
    );
    await expect(
      captureText({ ...base, text: "restricted fixture", sensitivity: "restricted" }),
    ).rejects.toThrow("Only internal capture is enabled");
    await expect(
      captureText({ ...base, text: "-----BEGIN PRIVATE KEY-----\nfixture" }),
    ).rejects.toThrow("secret-like content");
    expect(await exists(runtimeDirectory)).toBe(false);
  });
});
