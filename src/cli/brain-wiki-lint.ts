/** Monthly wiki lint: deterministic checks, WL pair export, WL answer ingestion. Thin argument
 * parser over `runWikiLint`; never calls a model; stdout carries counts and paths only. */
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { runWikiLint } from "../wiki/lint/run.ts";
import { loadSourcePack, WikiGeneratorError } from "../wiki/source-pack.ts";

const failure = (exitCode: number, code: string) => ({
  exitCode,
  output: JSON.stringify({ error: { code } }),
});
const absolute = (value: string | undefined): value is string =>
  typeof value === "string" && value !== "" && path.isAbsolute(value) && !value.includes("\0");
/** Real path of the file, or of its nearest existing ancestor joined with the rest. */
function canonicalPath(file: string): string {
  const resolved = path.resolve(file);
  let existing = resolved;
  let rest = "";
  for (;;) {
    try {
      return path.join(realpathSync(existing), rest);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return resolved;
      rest = path.join(path.basename(existing), rest);
      existing = parent;
    }
  }
}

const FLAGS = [
  "--vault-root",
  "--pack",
  "--pairs-out",
  "--wl-answers",
  "--queue-out",
  "--max-new-sources",
  "--today",
];

interface Parsed {
  vaultRoot: string;
  pack: string;
  pairsOut: string | undefined;
  wlAnswers: string | undefined;
  queueOut: string | undefined;
  maxNewSources: number | undefined;
  today: string;
  dryRun: boolean;
}

function parseArgs(args: readonly string[], todayDefault: string): Parsed | null {
  const values = new Map<string, string>();
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    const value = args[i + 1];
    if (!arg || !FLAGS.includes(arg) || value === undefined || values.has(arg)) return null;
    values.set(arg, value);
    i++;
  }
  const vaultRoot = values.get("--vault-root");
  const pack = values.get("--pack");
  if (!absolute(vaultRoot) || !absolute(pack)) return null;
  const optionalPath = (name: string) => {
    const value = values.get(name);
    return value === undefined ? undefined : absolute(value) ? value : null;
  };
  const pairsOut = optionalPath("--pairs-out");
  const wlAnswers = optionalPath("--wl-answers");
  const queueOut = optionalPath("--queue-out");
  if (pairsOut === null || wlAnswers === null || queueOut === null) return null;
  // Inputs and outputs must be distinct files, compared on their real paths so that a
  // symlinked directory cannot alias the source pack (or the answers) as an output.
  const distinct = [pack, pairsOut, queueOut, wlAnswers]
    .filter((f): f is string => f !== undefined)
    .map(canonicalPath);
  if (new Set(distinct).size !== distinct.length) return null;
  const today = values.get("--today") ?? todayDefault;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today) || Number.isNaN(Date.parse(`${today}T00:00:00Z`)))
    return null;
  const rawMax = values.get("--max-new-sources");
  const maxNewSources =
    rawMax === undefined ? undefined : /^[1-9]\d{0,2}$/.test(rawMax) ? Number(rawMax) : null;
  if (maxNewSources === null) return null;
  return { vaultRoot, pack, pairsOut, wlAnswers, queueOut, maxNewSources, today, dryRun };
}

export async function runWikiLintCli(
  args: readonly string[],
  deps: { now?: () => string } = {},
): Promise<{ exitCode: number; output: string }> {
  const now = deps.now ?? (() => new Date().toISOString());
  const parsed = parseArgs(args, now().slice(0, 10));
  if (parsed === null) return failure(2, "invalid_arguments");
  let packJson: unknown;
  try {
    packJson = JSON.parse(readFileSync(parsed.pack, "utf8"));
  } catch {
    return failure(1, "pack_unreadable");
  }
  try {
    const result = await runWikiLint({
      vaultRoot: parsed.vaultRoot,
      pack: loadSourcePack(packJson),
      today: parsed.today,
      now,
      dryRun: parsed.dryRun,
      ...(parsed.pairsOut !== undefined ? { pairsOut: parsed.pairsOut } : {}),
      ...(parsed.wlAnswers !== undefined ? { wlAnswers: parsed.wlAnswers } : {}),
      ...(parsed.queueOut !== undefined ? { queueOut: parsed.queueOut } : {}),
      ...(parsed.maxNewSources !== undefined ? { maxNewSources: parsed.maxNewSources } : {}),
    });
    return { exitCode: 0, output: JSON.stringify(result) };
  } catch (error) {
    if (error instanceof WikiGeneratorError) return failure(1, error.code);
    // Filesystem and unexpected failures are reported by code only; no paths or text on stdout.
    return failure(1, "wiki_lint_failed");
  }
}
