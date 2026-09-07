import { constants, type Stats } from "node:fs";
import { chmod, lstat, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { projectCanonicalRegistry } from "../domain/canonical-events.ts";
import type { LedgerEvent } from "../domain/event-ledger.ts";
import { SQLiteEventLedger } from "../storage/sqlite-event-ledger.ts";
import { loadTodayRuntimeInput, type TodayRuntimeInputFile } from "./today-runtime-input.ts";

export interface TodayInputRefreshOptions {
  readonly runtimeDirectory: string;
  readonly inputPath: string;
  readonly now?: () => string;
}

export interface TodayInputRefreshResult {
  readonly state: "no_input" | "refreshed";
  readonly sourceEventOffset: number;
  readonly candidates: number;
}

export type TodayInputRefreshErrorCode =
  | "invalid_provenance"
  | "invalid_runtime_path"
  | "missing_ledger"
  | "write_failed";

export class TodayInputRefreshError extends Error {
  constructor(
    readonly code: TodayInputRefreshErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TodayInputRefreshError";
  }
}

export async function refreshTodayRuntimeInput(
  options: TodayInputRefreshOptions,
): Promise<TodayInputRefreshResult> {
  const runtimeDirectory = validateRuntimeDirectory(options.runtimeDirectory);
  const inputPath = validateInputPath(options.inputPath, runtimeDirectory);
  const now = (options.now ?? (() => new Date().toISOString()))();
  const existing = await loadTodayRuntimeInput(inputPath, now);
  if (!existing) return { state: "no_input", sourceEventOffset: 0, candidates: 0 };

  const ledgerPath = path.join(runtimeDirectory, "ledger.sqlite");
  await assertRegularFile(ledgerPath, "missing_ledger");
  const ledger = new SQLiteEventLedger({ path: ledgerPath });
  try {
    const events = await readAllEvents(ledger);
    const head = await ledger.getHead();
    const registry = projectCanonicalRegistry(events);
    validateCandidateProvenance(existing.candidates, events, registry);
    const snapshot: TodayRuntimeInputFile = {
      schema_version: "osborn-today-runtime-input-v1",
      sourceEventOffset: head.last_offset,
      registry,
      authorizedCanonicalIds: existing.authorizedCanonicalIds,
      candidates: existing.candidates,
      cardBudget: existing.cardBudget,
      ...(existing.sensitiveSourcesEnabled === undefined
        ? {}
        : { sensitiveSourcesEnabled: existing.sensitiveSourcesEnabled }),
    };
    await writeAtomicJson(inputPath, snapshot);
    return {
      state: "refreshed",
      sourceEventOffset: head.last_offset,
      candidates: snapshot.candidates.length,
    };
  } finally {
    ledger.close();
  }
}

async function readAllEvents(ledger: SQLiteEventLedger): Promise<readonly LedgerEvent[]> {
  const events: LedgerEvent[] = [];
  let offset = 0;
  while (true) {
    const page = await ledger.readAfter(offset, 10_000);
    events.push(...page);
    const last = page.at(-1);
    if (!last || page.length < 10_000) return events;
    offset = last.offset;
  }
}

function validateCandidateProvenance(
  candidates: TodayRuntimeInputFile["candidates"],
  events: readonly LedgerEvent[],
  registry: TodayRuntimeInputFile["registry"],
): void {
  const eventsById = new Map<string, LedgerEvent>(events.map((event) => [event.event_id, event]));
  const objects = new Map(registry.objects.map((object) => [object.canonicalId, object]));
  for (const candidate of candidates) {
    const object = objects.get(candidate.canonicalId);
    if (
      object?.lifecycle !== "active" ||
      object.currentPath !== candidate.path ||
      candidate.provenance.some((source) => {
        const event = eventsById.get(source.sourceEventId);
        return (
          !event ||
          event.aggregate_id !== candidate.canonicalId ||
          new Date(event.occurred_at).toISOString() !== new Date(source.capturedAt).toISOString() ||
          (typeof event.payload.sensitivity === "string" &&
            event.payload.sensitivity !== candidate.sensitivity)
        );
      })
    ) {
      throw new TodayInputRefreshError(
        "invalid_provenance",
        "Today candidate provenance does not match the authoritative ledger and current registry.",
      );
    }
  }
}

function validateRuntimeDirectory(value: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value) || path.parse(value).root === value) {
    throw new TodayInputRefreshError(
      "invalid_runtime_path",
      "Today runtime directory must be absolute and non-root.",
    );
  }
  return path.normalize(value);
}

function validateInputPath(value: string, runtimeDirectory: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new TodayInputRefreshError(
      "invalid_runtime_path",
      "Today input path must be absolute and inside the runtime directory.",
    );
  }
  const normalized = path.normalize(value);
  const relative = path.relative(runtimeDirectory, normalized);
  if (relative.startsWith("..") || path.isAbsolute(relative) || relative === "") {
    throw new TodayInputRefreshError(
      "invalid_runtime_path",
      "Today input path must be a file inside the runtime directory.",
    );
  }
  return normalized;
}

async function assertRegularFile(filePath: string, missingCode: "missing_ledger"): Promise<Stats> {
  let metadata: Stats;
  try {
    metadata = await lstat(filePath);
  } catch {
    throw new TodayInputRefreshError(missingCode, "Today authoritative ledger is unavailable.");
  }
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new TodayInputRefreshError(
      "invalid_runtime_path",
      "Today authoritative ledger must be a regular file.",
    );
  }
  return metadata;
}

async function writeAtomicJson(filePath: string, value: TodayRuntimeInputFile): Promise<void> {
  const temporaryPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`,
  );
  const handle = await open(
    temporaryPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    await rename(temporaryPath, filePath);
    await chmod(filePath, 0o600);
    const directory = await open(path.dirname(filePath), constants.O_RDONLY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch {
    await handle.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
    throw new TodayInputRefreshError("write_failed", "Today input refresh could not be committed.");
  }
}
