/** Export the §5.8 feedback-event view of one reading plan as JSON lines, outside the runtime root. */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LocalConsoleStore } from "../local-console/store.ts";
import { feedbackEventsFor } from "../reading/triage-store.ts";

const failure = (exitCode: number, code: string) => ({
  exitCode,
  output: JSON.stringify({ error: { code } }),
});
const absolute = (v: string | undefined): v is string =>
  typeof v === "string" && v !== "" && path.isAbsolute(v) && !v.includes("\0");

/** An operator output must be a file outside the runtime root. */
export function outsideRoot(root: string, file: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel !== "" && (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}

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
    out = values.get("--out"),
    plan = values.get("--plan") ?? "latest";
  if (!absolute(root) || !absolute(out) || !out.endsWith(".jsonl") || !outsideRoot(root, out))
    return failure(2, "invalid_arguments");
  let store: LocalConsoleStore | undefined;
  try {
    store = new LocalConsoleStore({
      path: path.join(root, "brain.sqlite"),
      snapshots: path.join(root, "sources"),
    });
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
