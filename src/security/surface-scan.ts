import { closeSync, openSync, readdirSync, readSync, lstatSync } from "node:fs";
import path from "node:path";

/** Byte-level search for planted sentinels over a file tree and SQLite database/WAL files (CI and field checks). */
export interface Hit {
  file: string;
  needle: number;
}
/** The encodings a plaintext leak could take: UTF-8, JSON-escaped and base64 (three alignments). */
export function needleVariants(needle: string): Buffer[] {
  const raw = Buffer.from(needle);
  const out = [raw, Buffer.from(JSON.stringify(needle).slice(1, -1))];
  const ascii = JSON.stringify(needle)
    .slice(1, -1)
    .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  out.push(Buffer.from(ascii));
  for (let shift = 0; shift < 3; shift++) {
    const padded = Buffer.concat([Buffer.alloc(shift), raw]).toString("base64");
    // Drop the leading and trailing characters that depend on the neighbouring bytes.
    const core = padded.slice(shift === 0 ? 0 : 2, padded.length > 4 ? -2 : undefined);
    if (core.length >= 8) out.push(Buffer.from(core));
  }
  return out.filter((b, i) => out.findIndex((x) => x.equals(b)) === i);
}
export function scanForNeedles(roots: string[], needles: string[]): Hit[] {
  const variants = needles.map((needle) => needleVariants(needle));
  const hits: Hit[] = [];
  const visit = (file: string) => {
    const info = lstatSync(file);
    if (info.isDirectory()) {
      for (const name of readdirSync(file)) visit(path.join(file, name));
      return;
    }
    if (!info.isFile()) return;
    const fd = openSync(file, "r");
    try {
      // Streamed in overlapping windows so a needle straddling a boundary is still found.
      const longest = Math.max(...variants.flat().map((v) => v.length));
      const window = Buffer.alloc(8 * 1024 * 1024 + longest);
      let carry = 0;
      let position = 0;
      for (;;) {
        const read = readSync(fd, window, carry, window.length - carry, position);
        if (read === 0) break;
        position += read;
        const view = window.subarray(0, carry + read);
        variants.forEach((list, index) => {
          if (
            list.some((v) => view.includes(v)) &&
            !hits.some((h) => h.file === file && h.needle === index)
          )
            hits.push({ file, needle: index });
        });
        carry = Math.min(longest - 1, view.length);
        view.copy(window, 0, view.length - carry);
      }
    } finally {
      closeSync(fd);
    }
  };
  for (const root of roots) visit(root);
  return hits;
}
