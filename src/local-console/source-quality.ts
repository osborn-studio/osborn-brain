import {
  LEGACY_READING_DIGEST_PROMPT_VERSION,
  READING_DIGEST_PROMPT_VERSION,
} from "./reading-digest.ts";

/** Versioned prompt policy; frozen historical receipts remain readable under their old policy. */
export const SOURCE_QUALITY_PROMPT_VERSION = "t04b-v7-article-body-unknown-date";

export const usesArticleBodyPolicy = (version: string) =>
  version === SOURCE_QUALITY_PROMPT_VERSION ||
  version === LEGACY_READING_DIGEST_PROMPT_VERSION ||
  version === READING_DIGEST_PROMPT_VERSION;

/**
 * Only remove known generated trailing blocks from model input. Return an exact prefix,
 * so every retained quote keeps its original byte offset. Never edit frozen source bytes.
 * Ambiguous/malformed placement is held for review rather than silently losing article text.
 */
export function articleBody(text: string): string {
  const blocks: { start: number; end: number }[] = [];
  let active: { start: number; endMarker: string } | undefined;
  let fence: { char: string; length: number } | undefined;
  let offset = 0;
  for (const line of text.split(/(?<=\n)/)) {
    const plain = line.replace(/\r?\n$/, "");
    const marker = plain.trim();
    const fenced = plain.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fenced && !active) {
      const run = fenced[1] ?? "";
      if (!fence) fence = { char: run.charAt(0), length: run.length };
      else if (run[0] === fence.char && run.length >= fence.length && !fenced[2]?.trim())
        fence = undefined;
      offset += line.length;
      continue;
    }
    if (!fence) {
      const start =
        marker === "<!-- BATCH-20-ENTITIES-START -->"
          ? "<!-- BATCH-20-ENTITIES-END -->"
          : marker === "<!-- ↓ 以下为 OSBORN literature note 模板。由 Phase 11 自动追加。"
            ? "<!-- ↑ literature note 模板结束 -->"
            : undefined;
      if (start) {
        if (active) throw new Error("invalid_source");
        active = { start: offset, endMarker: start };
      } else if (active && marker === active.endMarker) {
        blocks.push({ start: active.start, end: offset + line.length });
        active = undefined;
      }
    }
    offset += line.length;
  }
  if (active) throw new Error("invalid_source");
  let end = text.length;
  for (const block of blocks.reverse()) {
    if (text.slice(block.end, end).trim()) throw new Error("invalid_source");
    end = block.start;
  }
  const body = text.slice(0, end);
  if (!body.trim()) throw new Error("invalid_source");
  return body;
}
