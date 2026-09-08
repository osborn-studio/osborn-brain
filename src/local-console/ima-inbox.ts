import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { hashBytes } from "../capture/local-source.ts";
import {
  IMA_MAX_BYTES,
  type ImaMarkdownSource,
  imaSourceKey,
  parseImaMarkdown,
} from "./ima-source.ts";
import type { ImaInboxConfig, InboxRecord, InboxScanStatus, InboxView } from "./inbox-types.ts";
import { safeRuntimePath } from "./instance-lock.ts";
import type { LocalConsoleStore } from "./store.ts";

const STABLE_MS = 10_000;
const SCAN_LIMIT = 5_000;
const IMPORT_LIMIT = 20;
const SCAN_MAX_BYTES = 64 * 1024 * 1024;
interface Candidate {
  filename: string;
  locator: string;
  parsed: Omit<ImaMarkdownSource, "bodyText">;
}

function sameFile(a: Stats, b: Stats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    b.nlink === 1
  );
}

/** No-follow, bounded read. Paths come only from the configured directory inventory. */
async function readSource(root: string, filename: string): Promise<Buffer> {
  const locator = path.join(root, filename);
  try {
    const info = safeRuntimePath(locator);
    if (!info?.isFile() || info.nlink !== 1) throw new Error("ima_unsafe_path");
  } catch {
    throw new Error("ima_unsafe_path");
  }
  const handle = await open(
    locator,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1) throw new Error("ima_unsafe_path");
    if (before.size > IMA_MAX_BYTES) throw new Error("ima_source_too_large");
    const buffer = Buffer.alloc(Math.min(before.size + 1, IMA_MAX_BYTES + 1));
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
      if (!bytesRead) break;
      total += bytesRead;
    }
    const after = await handle.stat();
    if (
      !sameFile(before, after) ||
      total !== before.size ||
      (await realpath(locator)) !== locator ||
      (await realpath(root)) !== root ||
      !sameFile(after, await lstat(locator))
    )
      throw new Error("ima_source_changed");
    return buffer.subarray(0, total);
  } finally {
    await handle.close();
  }
}

function errorClass(error: unknown, fallback: string): string {
  const code = error instanceof Error ? error.message : "";
  const known = new Set([
    "ima_unsafe_path",
    "ima_source_changed",
    "ima_source_too_large",
    "ima_invalid_frontmatter",
    "ima_invalid_text",
    "ima_frontmatter_too_large",
    "ima_wrong_source",
    "ima_invalid_id",
    "ima_invalid_media_type",
    "ima_invalid_title",
    "ima_invalid_synced_at",
    "ima_invalid_source_url",
    "locator_conflict",
    "ima_identity_conflict",
  ]);
  if (known.has(code)) return code;
  if (code === "source_changed") return "ima_source_changed";
  if (code === "source_too_large") return "ima_source_too_large";
  return fallback;
}

function initialStatus(): InboxScanStatus {
  return {
    configured: true,
    state: "idle",
    last_scan_at: null,
    error_class: null,
    discovered: 0,
    imported: 0,
    unchanged: 0,
    waiting_stable: 0,
    excluded: 0,
    failed: 0,
    issues: [],
  };
}

/** One collector inside the existing runtime lock; collection never dispatches a provider. */
export class ImaInbox {
  readonly #store: LocalConsoleStore;
  readonly #config: ImaInboxConfig;
  readonly #now: () => number;
  readonly #observed = new Map<string, { hash: string; since: number }>();
  readonly #attempted = new Map<string, number>();
  #active: Promise<void> | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  #stopped = false;

  constructor(
    store: LocalConsoleStore,
    config: ImaInboxConfig,
    options: { now?: () => number } = {},
  ) {
    this.#store = store;
    this.#config = structuredClone(config);
    this.#now = options.now ?? Date.now;
  }

  start(): void {
    if (this.#stopped || this.#timer) return;
    this.#timer = setInterval(() => {
      void this.scan().catch(() => {});
    }, this.#config.interval_seconds * 1_000);
    this.#timer.unref();
    void this.scan().catch(() => {});
  }

  scan(): Promise<void> {
    if (this.#stopped) return Promise.reject(new Error("inbox_stopped"));
    if (this.#active) return this.#active;
    this.#active = this.#run().finally(() => {
      this.#active = null;
    });
    return this.#active;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#active;
  }

  view(): InboxView {
    return {
      items: this.#store.listInbox(),
      scan: this.#store.inboxScanStatus() ?? initialStatus(),
    };
  }

  source(entryId: string) {
    if (!/^inb_[a-f0-9]{64}$/.test(entryId)) throw new Error("invalid_id");
    const record = this.#store.inboxRecord(entryId);
    if (record?.state !== "captured" || !record.version_id) throw new Error("source_unavailable");
    const snapshot = this.#store.snapshot(record.version_id);
    const parsed = parseImaMarkdown(snapshot.bytes);
    if (imaSourceKey(parsed) !== record.source_key || parsed.bodyHash !== record.body_sha256)
      throw new Error("source_unavailable");
    return {
      entry_id: entryId,
      title: record.title,
      version_id: record.version_id,
      source_text: parsed.bodyText,
      source_url: record.source_url,
      source_completeness:
        record.observed_source_completeness === "partial"
          ? "partial"
          : snapshot.snapshot.source_completeness,
    };
  }

  async #run(): Promise<void> {
    const status: InboxScanStatus = {
      ...initialStatus(),
      state: "running",
      last_scan_at: this.#now(),
    };
    this.#store.recordInboxScan(status);
    const issue = (filename: string, code: string) => {
      status.failed++;
      if (status.issues.length < 20)
        status.issues.push({
          filename: [...filename]
            .map((character) =>
              character.charCodeAt(0) < 32 ||
              character.charCodeAt(0) === 127 ||
              /[\\\u202a-\u202e\u2066-\u2069]/.test(character)
                ? "�"
                : character,
            )
            .join("")
            .slice(0, 255),
          error_class: code,
        });
    };
    try {
      const root = this.#config.root;
      try {
        if (!safeRuntimePath(root)?.isDirectory() || (await realpath(root)) !== root)
          throw new Error("ima_source_unavailable");
      } catch {
        throw new Error("ima_source_unavailable");
      }
      const names = await readdir(root);
      if (names.length > SCAN_LIMIT) throw new Error("ima_scan_limit");
      const candidates: Candidate[] = [];
      const seen = new Set<string>();
      let scannedBytes = 0;
      for (const filename of names.sort()) {
        if (this.#stopped) throw new Error("inbox_stopped");
        if (!filename.endsWith(".md") || /^[._]/.test(filename)) continue;
        status.discovered++;
        seen.add(filename);
        try {
          const bytes = await readSource(root, filename);
          scannedBytes += bytes.length;
          if (scannedBytes > SCAN_MAX_BYTES) throw new Error("ima_scan_limit");
          const hash = hashBytes(bytes);
          const previous = this.#observed.get(filename);
          if (!previous || previous.hash !== hash)
            this.#observed.set(filename, { hash, since: this.#now() });
          const stable = previous?.hash === hash && this.#now() - previous.since >= STABLE_MS;
          let parsed: ImaMarkdownSource;
          try {
            parsed = parseImaMarkdown(bytes);
          } catch (error) {
            if (!stable) {
              status.waiting_stable++;
              continue;
            }
            throw error;
          }
          if (
            parsed.mediaType !== "wechat" ||
            Date.parse(parsed.syncedAt) < Date.parse(this.#config.captured_after)
          ) {
            status.excluded++;
            continue;
          }
          if (!stable) {
            status.waiting_stable++;
            continue;
          }
          const { bodyText: _, ...metadata } = parsed;
          candidates.push({ filename, locator: path.join(root, filename), parsed: metadata });
        } catch (error) {
          if (error instanceof Error && error.message === "ima_scan_limit") throw error;
          issue(filename, errorClass(error, "ima_read_failed"));
        }
      }
      for (const filename of this.#observed.keys())
        if (!seen.has(filename)) this.#observed.delete(filename);
      const groups = new Map<string, Candidate[]>();
      for (const candidate of candidates) {
        const key = imaSourceKey(candidate.parsed);
        const group = groups.get(key) ?? [];
        group.push(candidate);
        groups.set(key, group);
      }
      const chosen: Candidate[] = [];
      for (const group of groups.values()) {
        if (new Set(group.map((item) => item.parsed.bodyHash)).size !== 1) {
          for (const item of group) issue(item.filename, "ima_identity_conflict");
          const first = group[0];
          if (first) {
            const prior = this.#store.inboxRecord(`inb_${imaSourceKey(first.parsed).slice(4)}`);
            if (prior)
              this.#store.recordInbox({
                ...prior,
                state: "failed",
                error_class: "ima_identity_conflict",
              });
          }
          continue;
        }
        group.sort(
          (a, b) =>
            Date.parse(b.parsed.syncedAt) - Date.parse(a.parsed.syncedAt) ||
            a.filename.localeCompare(b.filename),
        );
        chosen.push(group[0] as Candidate);
      }
      const retryPriority = (candidate: Candidate) => {
        const prior = this.#store.inboxRecord(`inb_${imaSourceKey(candidate.parsed).slice(4)}`);
        return prior?.state === "failed" && prior.raw_sha256 === candidate.parsed.rawHash ? 1 : 0;
      };
      for (const key of this.#attempted.keys()) if (!groups.has(key)) this.#attempted.delete(key);
      chosen.sort(
        (a, b) =>
          retryPriority(a) - retryPriority(b) ||
          (this.#attempted.get(imaSourceKey(a.parsed)) ?? 0) -
            (this.#attempted.get(imaSourceKey(b.parsed)) ?? 0) ||
          Date.parse(b.parsed.syncedAt) - Date.parse(a.parsed.syncedAt) ||
          a.filename.localeCompare(b.filename),
      );
      let changed = 0;
      for (const { parsed, locator, filename } of chosen) {
        if (this.#stopped) throw new Error("inbox_stopped");
        const sourceKey = imaSourceKey(parsed);
        const entryId = `inb_${sourceKey.slice(4)}`;
        const prior = this.#store.inboxRecord(entryId);
        const record: InboxRecord = {
          entry_id: entryId,
          source_key: sourceKey,
          locator,
          title: parsed.title,
          source_url: parsed.sourceUrl,
          media_type: parsed.mediaType,
          synced_at: parsed.syncedAt,
          raw_sha256: parsed.rawHash,
          body_sha256: parsed.bodyHash,
          observed_source_completeness: parsed.completeness,
          canonical_id: prior?.canonical_id ?? null,
          version_id: prior?.version_id ?? null,
          state: parsed.bodyState === "available" ? "captured" : parsed.bodyState,
          error_class: parsed.bodyState === "available" ? null : `ima_${parsed.bodyState}`,
        };
        if (
          prior?.raw_sha256 === record.raw_sha256 &&
          prior.locator === locator &&
          prior.state !== "failed"
        ) {
          status.unchanged++;
          continue;
        }
        if (changed >= IMPORT_LIMIT) {
          status.waiting_stable++;
          continue;
        }
        changed++;
        this.#attempted.set(sourceKey, this.#now());
        try {
          if (
            parsed.bodyState === "available" &&
            !(
              prior?.state === "captured" &&
              prior.version_id &&
              prior.body_sha256 === parsed.bodyHash
            )
          ) {
            const imported = await this.#store.ingest({
              locator,
              allowlist: [root],
              sourceKey,
              sourceCompleteness: parsed.completeness,
              expectedRawSha256: parsed.rawHash,
              maxBytes: IMA_MAX_BYTES,
            });
            record.canonical_id = imported.canonical_id;
            record.version_id = imported.version_id;
          } else if (parsed.bodyState === "available" && prior?.version_id) {
            // A body-only reuse must still reserve/check its new acquisition alias.
            if (hashBytes(await readSource(root, filename)) !== parsed.rawHash)
              throw new Error("ima_source_changed");
            this.#store.registerSnapshot(this.#store.snapshot(prior.version_id).snapshot, locator);
          }
          this.#store.recordInbox(record);
          if (
            prior?.version_id &&
            record.version_id === prior.version_id &&
            record.state === "captured"
          )
            status.unchanged++;
          else status.imported++;
        } catch (error) {
          const code = errorClass(error, "ima_ingest_failed");
          this.#store.recordInbox({
            ...record,
            canonical_id: prior?.canonical_id ?? null,
            version_id: prior?.version_id ?? null,
            state: "failed",
            error_class: code,
          });
          issue(filename, code);
        }
      }
      // Report missing recent acquisition files without discarding readable frozen snapshots.
      for (const item of this.#store.listInbox()) {
        const record = this.#store.inboxRecord(item.entry_id);
        if (
          record &&
          path.dirname(record.locator) === root &&
          !seen.has(path.basename(record.locator))
        )
          issue(path.basename(record.locator), "ima_source_missing");
      }
      status.state = "succeeded";
    } catch (error) {
      status.state = "failed";
      status.error_class =
        error instanceof Error && ["ima_scan_limit", "inbox_stopped"].includes(error.message)
          ? error.message
          : "ima_source_unavailable";
    }
    status.last_scan_at = this.#now();
    this.#store.recordInboxScan(status);
  }
}
