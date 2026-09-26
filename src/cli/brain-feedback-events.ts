/** Export the §5.8 feedback-event view of one reading plan as JSON lines, outside the runtime root. */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { LocalConsoleStore } from "../local-console/store.ts";
import { feedbackEventsFor } from "../reading/triage-store.ts";

const failure = (exitCode: number, code: string) => ({
  exitCode,
  output: JSON.stringify({ error: { code } }),
});
const absolute = (v: string | undefined): v is string =>
  typeof v === "string" && v !== "" && path.isAbsolute(v) && !v.includes("\0");

/** Real path of a file: symlinks on its nearest existing ancestor are resolved, the rest appended. */
function canonical(file: string): string {
  let existing = path.resolve(file);
  let rest = "";
  for (;;) {
    try {
      return path.join(realpathSync(existing), rest);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return path.resolve(file);
      rest = path.join(path.basename(existing), rest);
      existing = parent;
    }
  }
}

/**
 * An operator output: absolute, with the expected extension, not itself a symlink or a
 * non-regular file, and outside the runtime root once every symlink on the way is resolved.
 * Returns the real path to write, or null when the destination is refused.
 */
export function resolveOutput(
  root: string,
  file: string | undefined,
  extension: string,
): string | null {
  if (!absolute(file) || !file.endsWith(extension)) return null;
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
  } catch {
    // Absent: fine, the parent chain still gets resolved below.
  }
  const real = canonical(file);
  const rel = path.relative(canonical(root), real);
  const outside =
    rel !== "" && (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
  return outside ? real : null;
}

/** True when `file` is absent or `isOurs` recognises its content: foreign files are never replaced. */
export function ownedOrAbsent(file: string, isOurs: (content: string) => boolean): boolean {
  if (!existsSync(file)) return true;
  try {
    return isOurs(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

/** Open an existing runtime read-only; throws when there is no database to read. */
export function openReadonlyStore(root: string): LocalConsoleStore {
  return new LocalConsoleStore({
    path: path.join(root, "brain.sqlite"),
    snapshots: path.join(root, "sources"),
    readonly: true,
  });
}

const isEventRow = (line: string): boolean => {
  try {
    const row = JSON.parse(line);
    return (
      typeof row === "object" &&
      row !== null &&
      typeof row.source_channel === "string" &&
      typeof row.event_type === "string"
    );
  } catch {
    return false;
  }
};

export async function runFeedbackEventsCli(
  args: readonly string[],
): Promise<{ exitCode: number; output: string }> {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i],
      value = args[i + 1];
    if (
      !flag ||
      value === undefined ||
      !["--runtime-root", "--out", "--plan"].includes(flag) ||
      values.has(flag)
    )
      return failure(2, "invalid_arguments");
    values.set(flag, value);
  }
  const root = values.get("--runtime-root"),
    plan = values.get("--plan") ?? "latest";
  if (!absolute(root)) return failure(2, "invalid_arguments");
  const out = resolveOutput(root, values.get("--out"), ".jsonl");
  if (out === null) return failure(2, "invalid_arguments");
  // An existing file is replaced only when it is empty or every line is one of our event rows.
  if (
    !ownedOrAbsent(out, (content) =>
      content
        .split("\n")
        .filter((l) => l.trim() !== "")
        .every(isEventRow),
    )
  )
    return failure(1, "output_conflict");
  let store: LocalConsoleStore | undefined;
  try {
    try {
      store = openReadonlyStore(root);
    } catch {
      return failure(1, "runtime_unavailable");
    }
    const rows = feedbackEventsFor(store, plan);
    if (!rows) return failure(1, "reading_plan_unavailable");
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(
      out,
      rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""),
      "utf8",
    );
    return { exitCode: 0, output: JSON.stringify({ rows: rows.length, out }) };
  } catch {
    return failure(1, "feedback_events_failed");
  } finally {
    store?.close();
  }
}
