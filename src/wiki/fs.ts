/** Write-boundary helpers shared by the wiki generator and lint: everything Brain writes must
 * stay inside `<vault>/wiki/`, checked with lstat at the moment of use (the vault is shared and
 * may change between planning and writing). */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { WikiGeneratorError } from "./source-pack.ts";

export function lstatOrNull(file: string) {
  try {
    return lstatSync(file);
  } catch {
    return null;
  }
}

/** Existing page content, or null when absent. Anything but a regular file is a conflict. */
export function readExisting(absPath: string, relPath: string): string | null {
  const stat = lstatOrNull(absPath);
  if (stat === null) return null;
  if (stat.isSymbolicLink() || !stat.isFile())
    throw new WikiGeneratorError("wiki_write_conflict", relPath);
  return readFileSync(absPath, "utf8");
}

/** Every directory on the way to `relPath` must be a real directory (no symlinks), checked at
 * the moment of writing: the vault is shared and may change while a provider call is pending. */
export function assertOwnedPath(vaultRoot: string, relPath: string): string {
  // The root itself first: a vault swapped for a symlink would make every descendant check
  // pass against a foreign tree.
  const rootStat = lstatOrNull(vaultRoot);
  let realRoot: string;
  try {
    realRoot = realpathSync(vaultRoot);
  } catch {
    throw new WikiGeneratorError("wiki_write_conflict", relPath);
  }
  if (
    rootStat === null ||
    rootStat.isSymbolicLink() ||
    !rootStat.isDirectory() ||
    realRoot !== path.resolve(vaultRoot)
  )
    throw new WikiGeneratorError("wiki_write_conflict", relPath);
  const parts = relPath.split("/");
  let current = vaultRoot;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const stat = lstatOrNull(current);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory())
      throw new WikiGeneratorError("wiki_write_conflict", relPath);
  }
  return path.join(current, parts[parts.length - 1] ?? "");
}
