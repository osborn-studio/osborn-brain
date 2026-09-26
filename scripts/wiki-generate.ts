// bun run scripts/wiki-generate.ts --vault-root <abs> --pack <abs.json> [--dry-run] [--provider claude|deepseek]
//   [--work-dir <abs>] [--deepseek-credential <abs>] [--model <id>] [--max-calls N] [--max-cost-usd X]
// Generates wiki company/theme pages from an Alpha source pack (WP-B2). Real runs cost model money.
import { runWikiGenerateCli } from "../src/cli/brain-wiki-generate.ts";

const result = await runWikiGenerateCli(process.argv.slice(2));
console.log(result.output);
process.exitCode = result.exitCode;
