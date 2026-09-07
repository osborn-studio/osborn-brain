import { realpathSync } from "node:fs";
import path from "node:path";

// The OSBORN-internal package is byte-for-byte pinned in config/local-curator-package.json.
// Resolve from this checkout, never from another developer's workspace or installed skill.
export const CURATOR_FIXTURE_ROOT = path.resolve(
  import.meta.dir,
  "../../vendor/osborn-vault-curator",
);
export const CURATOR_FIXTURE_MANIFEST = path.resolve(
  import.meta.dir,
  "../../vendor/osborn-vault-curator-release.json",
);

export function fixturePython(): string {
  const executable = Bun.which("python3");
  if (!executable) throw new Error("Python 3.9+ is required for the pinned Curator tests.");
  return realpathSync(executable);
}
