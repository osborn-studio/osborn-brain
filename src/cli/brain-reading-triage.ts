/** `export`: policy-gated triage items for Alpha's judge-triage. `compare`: join answers with
 * local selection and owner labels into a report. Both read-only over the runtime store. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import answersSchema from "../../config/reading-triage-answers.schema.json" with { type: "json" };
import type { LocalConsoleStore } from "../local-console/store.ts";
import { compareTriage, itemsHash, renderTriageMarkdown } from "../reading/triage-compare.ts";
import type { TriageItemsDocument } from "../reading/triage-export.ts";
import {
  compareInputsFor,
  exportTriage,
  loadPolicyRules,
  noPolicy,
  readPlanView,
} from "../reading/triage-store.ts";
import { openReadonlyStore, ownedOrAbsent, resolveOutput } from "./brain-feedback-events.ts";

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
      ? ["--runtime-root", "--plan", "--out", "--policy"]
      : ["--runtime-root", "--plan", "--items", "--answers", "--out"],
  );
  if (!values) return failure(2, "invalid_arguments");
  const root = values.get("--runtime-root"),
    plan = values.get("--plan") ?? "latest";
  if (!absolute(root)) return failure(2, "invalid_arguments");
  const out = resolveOutput(root, values.get("--out"), ".json");
  if (out === null) return failure(2, "invalid_arguments");
  const policyPath = values.get("--policy");
  if (policyPath !== undefined && !absolute(policyPath)) return failure(2, "invalid_arguments");
  let store: LocalConsoleStore | undefined;
  try {
    try {
      store = openReadonlyStore(root);
    } catch {
      return failure(1, "runtime_unavailable");
    }
    if (command === "export") {
      // Without a policy file no source is authorized: every item is excluded as policy_unknown.
      let policyFor = noPolicy;
      if (policyPath !== undefined) {
        try {
          policyFor = loadPolicyRules(JSON.parse(readFileSync(policyPath, "utf8")));
        } catch {
          return failure(1, "policy_invalid");
        }
      }
      // An existing destination is replaced only when it is a previous items export.
      if (!ownedOrAbsent(out, (c) => c.includes('"schema_name":"brain-reading-triage-items"')))
        return failure(1, "output_conflict");
      const doc = exportTriage(store, plan, now(), policyFor);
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
    // The hash binds the document; membership binds each answer: only exported items, each once.
    const exported = new Set(items.items.map((i) => i.item_id));
    const seen = new Set<string>();
    for (const a of (answers as { answers: { item_id: string }[] }).answers) {
      if (!exported.has(a.item_id) || seen.has(a.item_id)) return failure(1, "answers_membership");
      seen.add(a.item_id);
    }
    const view = readPlanView(store, plan);
    if (!view) return failure(1, "reading_plan_unavailable");
    if (items.plan_id !== view.plan.plan_id) return failure(1, "plan_mismatch");
    // Both outputs must be ours (or absent): an operator's note at either path is never overwritten.
    const markdownOut = out.replace(/\.json$/, ".md");
    if (resolveOutput(root, markdownOut, ".md") === null) return failure(2, "invalid_arguments");
    if (
      !ownedOrAbsent(out, (c) => c.includes('"generated_by": "brain-reading-triage"')) ||
      !ownedOrAbsent(markdownOut, (c) => c.includes(REPORT_MARKER))
    )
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
