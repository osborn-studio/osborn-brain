import { hashBytes } from "../capture/local-source.ts";

export const IMA_MAX_BYTES = 2 * 1024 * 1024;
export const IMA_MAX_FRONTMATTER_BYTES = 16 * 1024;

export interface ImaMarkdownSource {
  readonly mediaId: string;
  readonly kbId: string;
  readonly mediaType: string;
  readonly title: string;
  readonly sourceUrl: string | null;
  readonly syncedAt: string;
  readonly bodyHash: string;
  readonly bodyText: string;
  readonly rawHash: string;
  readonly completeness: "partial" | "unknown";
  readonly bodyState: "available" | "missing_body" | "unsupported";
}

const KEYS = new Set([
  "media_id",
  "type",
  "source",
  "kb_id",
  "kb_name",
  "media_type",
  "title",
  "folder_id",
  "tags",
  "images_downloaded",
  "images_failed",
  "synced_at",
  "source_url",
  "attachment",
  "content_format",
  "notebook_id",
  "original_author",
  "publish_time",
  "keywords",
  "lead_paragraph",
  "extracted_metrics",
]);
function forbiddenText(value: string, multiline: boolean): boolean {
  for (const character of value) {
    const point = character.codePointAt(0) ?? 0;
    if (
      (point < 32 && !(multiline && [9, 10, 13].includes(point))) ||
      (point >= 127 && point <= 159) ||
      (point >= 0xd800 && point <= 0xdfff) ||
      point === 0x200e ||
      point === 0x200f ||
      point === 0xfeff ||
      (point >= 0x202a && point <= 0x202e) ||
      (point >= 0x2066 && point <= 0x2069)
    )
      return true;
  }
  return false;
}

function invalidFrontmatter(): never {
  throw new Error("ima_invalid_frontmatter");
}

function safeString(value: unknown): value is string {
  return typeof value === "string" && value.length <= 4096 && !forbiddenText(value, false);
}

function jsonCompatibleQuotes(raw: string): string {
  let value = "";
  for (let cursor = 0; cursor < raw.length; cursor++) {
    if (raw[cursor] === "\\" && cursor + 1 < raw.length) {
      // PyYAML can preserve a wrapped leading space with \ . Keep ordinary
      // JSON escape pairs intact, including an escaped literal backslash.
      const next = raw[++cursor] ?? "";
      value += next === " " ? " " : `\\${next}`;
    } else value += raw[cursor];
  }
  return value;
}

function scalar(raw: string, multiline = false): string {
  let value: unknown = raw;
  if (raw.startsWith('"')) {
    try {
      value = JSON.parse(jsonCompatibleQuotes(raw));
    } catch {
      invalidFrontmatter();
    }
  } else if (raw.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(raw)) invalidFrontmatter();
    value = raw.slice(1, -1).replace(/''/g, "'");
  } else if (!raw || /^[&*!>|{[\]%@`]/.test(raw) || /:\s|(?:^|\s)#/.test(raw)) {
    invalidFrontmatter();
  }
  if (typeof value !== "string" || value.length > 4096 || forbiddenText(value, multiline))
    invalidFrontmatter();
  return value;
}

function inlineList(raw: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    invalidFrontmatter();
  }
  if (!Array.isArray(value) || value.length > 100 || !value.every(safeString)) invalidFrontmatter();
  return value;
}

const METRIC_KEYS = new Set(["money_wan", "money_yi", "year", "percentage", "dates_mentioned"]);

/**
 * Accept the producer's scalars/JSON lists plus the observed historical curator
 * rewrite: single quoted/folded scalars, tags/keywords lists and known metric
 * lists. Enrichment is validated but is never returned as original evidence.
 * No YAML resolver, aliases, arbitrary nesting, tags or executable types.
 */
function frontmatter(header: string): Map<string, string | number | string[]> {
  const result = new Map<string, string | number | string[]>();
  const lines = header.split("\n");
  for (let cursor = 0; cursor < lines.length; cursor++) {
    const match = /^([a-z_][a-z0-9_]*):(?: (.*))?$/.exec(lines[cursor] ?? "");
    const key = match?.[1];
    let raw = match?.[2] ?? "";
    if (!key || !KEYS.has(key) || result.has(key)) invalidFrontmatter();
    if (key === "tags" || key === "keywords") {
      const values = raw ? inlineList(raw) : [];
      while (!raw && lines[cursor + 1]?.startsWith("- ")) {
        values.push(scalar((lines[++cursor] ?? "").slice(2)));
        if (values.length > 100) invalidFrontmatter();
      }
      result.set(key, values);
    } else if (key === "extracted_metrics") {
      if (raw && raw !== "{}") invalidFrontmatter();
      const metricKeys = new Set<string>();
      while (!raw && lines[cursor + 1]?.startsWith("  ")) {
        const metric = /^ {2}([a-z_]+):(?: (.*))?$/.exec(lines[++cursor] ?? "");
        const metricKey = metric?.[1];
        const metricRaw = metric?.[2] ?? "";
        if (!metricKey || !METRIC_KEYS.has(metricKey) || metricKeys.has(metricKey))
          invalidFrontmatter();
        metricKeys.add(metricKey);
        if (metricRaw) inlineList(metricRaw);
        let count = 0;
        while (!metricRaw && lines[cursor + 1]?.startsWith("  - ")) {
          scalar((lines[++cursor] ?? "").slice(4));
          if (++count > 100) invalidFrontmatter();
        }
      }
      result.set(key, "validated_enrichment");
    } else if (key === "images_downloaded" || key === "images_failed") {
      if (!/^(0|[1-9][0-9]{0,6})$/.test(raw)) invalidFrontmatter();
      result.set(key, Number(raw));
    } else {
      const multiline = ["original_author", "lead_paragraph"].includes(key);
      while (["title", "original_author", "lead_paragraph"].includes(key)) {
        const next = lines[cursor + 1];
        if (multiline && next === "" && /^ {2}[^ \t]/.test(lines[cursor + 2] ?? "")) {
          raw += raw.startsWith('"') ? "\\n" : "\n";
          cursor++;
        } else if (/^ {2}[^ \t]/.test(next ?? "")) {
          let trailingSlashes = 0;
          for (let i = raw.length - 1; i >= 0 && raw[i] === "\\"; i--) trailingSlashes++;
          raw =
            raw.startsWith('"') && trailingSlashes % 2 === 1
              ? raw.slice(0, -1) + (next ?? "").slice(2)
              : `${raw} ${(next ?? "").slice(2)}`;
          cursor++;
        } else break;
      }
      result.set(key, scalar(raw, multiline));
    }
  }
  return result;
}

function id(value: unknown): string {
  // Opaque producer IDs include base64 punctuation. They are hashed with their
  // knowledge-base ID, never interpolated into a filesystem path or URL.
  if (typeof value !== "string" || !/^[A-Za-z0-9_+/=-]{1,256}$/.test(value))
    throw new Error("ima_invalid_id");
  return value;
}

export function imaSourceKey(input: { readonly kbId: string; readonly mediaId: string }): string {
  return `ima:${hashBytes(JSON.stringify([id(input.kbId), id(input.mediaId)]))}`;
}

function closingParenthesis(body: string, start: number): number {
  let depth = 0;
  for (let cursor = start; cursor < body.length; cursor++) {
    const character = body[cursor];
    if (character === "\n" || character === "\r") return -1;
    if (character === "\\") cursor++;
    else if (character === "(") depth++;
    else if (character === ")" && --depth === 0) return cursor + 1;
  }
  return -1;
}

function imageEnd(body: string, start: number): number {
  if (!body.startsWith("![", start)) return -1;
  if (body.startsWith("![[", start)) {
    const end = body.indexOf("]]", start + 3);
    return end < 0 ? -1 : end + 2;
  }
  const end = body.indexOf("]", start + 2);
  if (end < 0) return -1;
  if (body[end + 1] === "(") return closingParenthesis(body, end + 1);
  if (body[end + 1] === "[") {
    const referenceEnd = body.indexOf("]", end + 2);
    return referenceEnd < 0 ? -1 : referenceEnd + 1;
  }
  return end + 1; // Markdown shortcut image reference.
}

/**
 * Detect absent text without changing evidence. Walk forward and stop at the
 * first textual token; global image regexes can be quadratic on malformed input.
 */
function hasBodyText(body: string): boolean {
  let cursor = 0;
  while (cursor < body.length) {
    const character = body[cursor] ?? "";
    if (/[\s#>*_~`|-]/.test(character)) {
      cursor++;
      continue;
    }
    let end = -1;
    if (body.startsWith("![", cursor)) end = imageEnd(body, cursor);
    else if (body.startsWith("[![", cursor)) {
      const image = imageEnd(body, cursor + 1);
      if (image >= 0 && body.startsWith("](", image)) end = closingParenthesis(body, image + 1);
    } else if (body.startsWith("<!--", cursor)) {
      const comment = body.indexOf("-->", cursor + 4);
      end = comment < 0 ? body.length : comment + 3;
    } else if (
      character === "<" &&
      /^<\/?(?:img|p|div|br|a|figure)(?:\s|\/?>)/i.test(body.slice(cursor, cursor + 16))
    ) {
      const tag = body.indexOf(">", cursor + 1);
      if (tag >= 0) end = tag + 1;
    } else if (character === "[") {
      const label = body.indexOf("]:", cursor + 1);
      const newline = body.indexOf("\n", cursor);
      if (label >= 0 && (newline < 0 || label < newline))
        end = newline < 0 ? body.length : newline + 1;
    }
    if (end <= cursor) return true;
    cursor = end;
  }
  return false;
}

/** Pure bounded adapter. Original notes and raw bytes are never modified. */
export function parseImaMarkdown(bytes: Uint8Array): ImaMarkdownSource {
  if (bytes.byteLength > IMA_MAX_BYTES) throw new Error("ima_source_too_large");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("ima_invalid_text");
  }
  if (forbiddenText(text, true)) throw new Error("ima_invalid_text");
  if (!text.startsWith("---\n")) invalidFrontmatter();
  const end = text.indexOf("\n---\n", 4);
  const header = text.slice(4, end < 0 ? undefined : end);
  if (new TextEncoder().encode(header).byteLength > IMA_MAX_FRONTMATTER_BYTES)
    throw new Error("ima_frontmatter_too_large");
  if (end < 0) invalidFrontmatter();
  const metadata = frontmatter(header);
  if (metadata.get("source") !== "ima") throw new Error("ima_wrong_source");
  const mediaId = id(metadata.get("media_id"));
  const kbId = id(metadata.get("kb_id"));
  const mediaType = metadata.get("media_type");
  if (typeof mediaType !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(mediaType))
    throw new Error("ima_invalid_media_type");
  const title = metadata.get("title");
  if (typeof title !== "string" || !title.trim() || title.length > 1000)
    throw new Error("ima_invalid_title");
  const syncedAt = metadata.get("synced_at");
  if (
    typeof syncedAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(syncedAt) ||
    !Number.isFinite(Date.parse(syncedAt)) ||
    new Date(syncedAt).toISOString() !== syncedAt
  )
    throw new Error("ima_invalid_synced_at");
  const url = metadata.get("source_url");
  let sourceUrl: string | null = null;
  if (url !== undefined) {
    if (typeof url !== "string" || /\s/.test(url)) throw new Error("ima_invalid_source_url");
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("ima_invalid_source_url");
    }
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password
    )
      throw new Error("ima_invalid_source_url");
    sourceUrl = url;
  }
  // The producer ensures one final LF. Remove exactly that one LF; preserve all
  // other whitespace, CRs and quotes, and exclude volatile frontmatter entirely.
  const rawBody = text.slice(end + 5);
  const bodyText = rawBody.endsWith("\n") ? rawBody.slice(0, -1) : rawBody;
  const format = metadata.get("content_format");
  const unsupported =
    !["markdown", "markdown-from-html"].includes(String(format)) ||
    /^> Original file downloaded to attachments(?:\r?\n|$)/.test(bodyText);
  const bodyState = unsupported
    ? "unsupported"
    : hasBodyText(bodyText)
      ? "available"
      : "missing_body";
  return {
    mediaId,
    kbId,
    mediaType,
    title,
    sourceUrl,
    syncedAt,
    bodyText,
    bodyHash: hashBytes(bodyText),
    rawHash: hashBytes(bytes),
    bodyState,
    completeness:
      bodyState !== "available" || Number(metadata.get("images_failed") ?? 0) > 0
        ? "partial"
        : "unknown",
  };
}
