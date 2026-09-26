/** `export`: policy-gated triage items for Alpha's judge-triage. `compare`: join answers with
 * local selection and owner labels into a report. Both read-only over the runtime store. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import answersSchema from "../../config/reading-triage-answers.schema.json" with { type: "json" };
import { LocalConsoleStore } from "../local-console/store.ts";
import { compareTriage, itemsHash, renderTriageMarkdown } from "../reading/triage-compare.ts";
import type { TriageItemsDocument } from "../reading/triage-export.ts";
import { compareInputsFor, exportTriage, readPlanView } from "../reading/triage-store.ts";
import { outsideRoot } from "./brain-feedback-events.ts";

const failure = (exitCode: number, code: string) => ({
  exitCode,
  output: JSON.stringify({ error: { code } }),
});
const absolute = (v: string | undefined): v is string =>
  typeof v === "string" && v !== "" && path.isAbsolute(v) && !v.includes("\0");
const validateAnswers = new Ajv({ strict: true }).compile(answersSchema);
const REPORT_MARKER = "<!-- brain-reading-triage report -->";

function parse(args: readonly string[], allowed: string[]): Map<string, string> | null {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i],
      value = args[i + 1];
    if (!flag || value === undefined || !allowed.includes(flag) || values.has(flag)) return null;
    values.set(flag, value);
  }
  return values;
}

export async function runReadingTriageCli(
  args: readonly string[],
  deps: { now?: () => string } = {},
): Promise<{ exitCode: number; output: string }> {
  const now = deps.now ?? (() => new Date().toISOString());
  const [command, ...rest] = args;
  if (command !== "export" && command !== "compare") return failure(2, "invalid_arguments");
  const values = parse(
    rest,
    command === "export"
      ? ["--runtime-root", "--plan", "--out"]
      : ["--runtime-root", "--plan", "--items", "--answers", "--out"],
  );
  if (!values) return failure(2, "invalid_arguments");
  const root = values.get("--runtime-root"),
    out = values.get("--out"),
    plan = values.get("--plan") ?? "latest";
  if (!absolute(root) || !absolute(out) || !out.endsWith(".json") || !outsideRoot(root, out))
    return failure(2, "invalid_arguments");
  let store: LocalConsoleStore | undefined;
  try {
    store = new LocalConsoleStore({
      path: path.join(root, "brain.sqlite"),
      snapshots: path.join(root, "sources"),
    });
    if (command === "export") {
      const doc = exportTriage(store, plan, now());
      if (!doc) return failure(1, "reading_plan_unavailable");
      mkdirSync(path.dirname(out), { recursive: true });
      writeFileSync(out, `${JSON.stringify(doc)}\n`, "utf8");
      return {
        exitCode: 0,
        output: JSON.stringify({
          out,
          plan_id: doc.plan_id,
          items: doc.items.length,
          excluded: doc.excluded.length,
        }),
      };
    }
    const itemsPath = values.get("--items"),
      answersPath = values.get("--answers");
    if (!absolute(itemsPath) || !absolute(answersPath)) return failure(2, "invalid_arguments");
    let items: TriageItemsDocument, answers: unknown;
    try {
      items = JSON.parse(readFileSync(itemsPath, "utf8")) as TriageItemsDocument;
      answers = JSON.parse(readFileSync(answersPath, "utf8"));
    } catch {
      return failure(1, "input_unreadable");
    }
    if (!validateAnswers(answers)) return failure(1, "answers_schema");
    // The answers must have been produced from exactly this items file.
    if (
      (answers as { items_hash: string }).items_hash !==
      itemsHash(items as unknown as Record<string, unknown>)
    )
      return failure(1, "answers_mismatch");
    const view = readPlanView(store, plan);
    if (!view) return failure(1, "reading_plan_unavailable");
    if (items.plan_id !== view.plan.plan_id) return failure(1, "plan_mismatch");
    // Both outputs must be ours (or absent): an operator's note at either path is never overwritten.
    const markdownOut = out.replace(/\.json$/, ".md");
    const ours = (file: string, marker: string) =>
      !existsSync(file) || readFileSync(file, "utf8").includes(marker);
    if (!ours(out, '"generated_by": "brain-reading-triage"') || !ours(markdownOut, REPORT_MARKER))
      return failure(1, "output_conflict");
    const inputs = compareInputsFor(view);
    const report = compareTriage({
      items: inputs.items,
      excluded: items.excluded,
      answers: answers as { answers: { item_id: string; triage: "read" | "skip" | "abstain" }[] },
      labels: inputs.labels,
    });
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(
      out,
      `${JSON.stringify({ generated_by: "brain-reading-triage", ...report }, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(markdownOut, `${REPORT_MARKER}\n${renderTriageMarkdown(report)}`, "utf8");
    return { exitCode: 0, output: JSON.stringify({ out, totals: report.totals }) };
  } catch {
    return failure(1, "reading_triage_failed");
  } finally {
    store?.close();
  }
}
