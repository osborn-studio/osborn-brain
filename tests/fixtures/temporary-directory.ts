import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Canonicalize the existing parent: macOS /tmp is a symlink, while runtime
// path checks deliberately reject symlink ancestors. Linux has no /private/tmp.
export function temporaryDirectory(prefix: string): string {
  return mkdtempSync(path.join(realpathSync(tmpdir()), prefix));
}
