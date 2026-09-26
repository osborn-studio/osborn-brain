// bun run scripts/wiki-lint.ts --vault-root <abs> --pack <abs.json> [--pairs-out <abs>] [--wl-answers <abs>]
//   [--queue-out <abs>] [--max-new-sources N] [--today YYYY-MM-DD] [--dry-run]
// Monthly wiki lint (WP-B3): deterministic checks, WL candidate pairs, WL answers → suggestions.
// Never calls a model; the only page field it changes is last_lint_at.
import { runWikiLintCli } from "../src/cli/brain-wiki-lint.ts";

const result = await runWikiLintCli(process.argv.slice(2));
console.log(result.output);
process.exitCode = result.exitCode;
