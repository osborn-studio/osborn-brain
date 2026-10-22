import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalConsoleStore } from "../src/local-console/store.ts";
import { checkSchema, inventory } from "../src/security/encryption-surface.ts";
import { scanForNeedles } from "../src/security/surface-scan.ts";

// Encryption surface (spec 7.4).
//   --list                      the classified surface as JSON
//   --check                     the registry must classify every column of a freshly created store
//   --scan <dir>... --needle <s>...   byte search (database, WAL and files); exit 2 on any hit
const args = process.argv.slice(2);
if (args.includes("--list")) {
  console.log(JSON.stringify(inventory(), null, 2));
} else if (args.includes("--check")) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "brain-surface-")));
  try {
    mkdirSync(path.join(root, "sources"));
    const file = path.join(root, "brain.sqlite");
    new LocalConsoleStore({ path: file, snapshots: path.join(root, "sources") }).close();
    const db = new Database(file, { readonly: true });
    const problems = checkSchema(db);
    db.close();
    console.log(JSON.stringify({ ok: problems.length === 0, problems }));
    process.exitCode = problems.length ? 2 : 0;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
} else if (args.includes("--scan")) {
  const needleAt = args.indexOf("--needle");
  const roots = args.slice(args.indexOf("--scan") + 1, needleAt < 0 ? undefined : needleAt);
  const needles = needleAt < 0 ? [] : args.slice(needleAt + 1);
  const hits = scanForNeedles(roots, needles);
  console.log(JSON.stringify({ ok: hits.length === 0, hits }));
  process.exitCode = hits.length ? 2 : 0;
} else {
  console.error(
    "usage: encryption-surface.ts --list | --check | --scan <dir>... --needle <text>...",
  );
  process.exitCode = 1;
}
