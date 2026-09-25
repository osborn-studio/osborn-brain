// bun run scripts/search-articles.ts --runtime-root <dir> --q "<keywords>" [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--limit N]
// Read-only: prints the same JSON as POST /api/articles/search on the local console.
import { runArticleSearchCli } from "../src/cli/brain-article-search.ts";

const result = runArticleSearchCli(process.argv.slice(2));
console.log(result.output);
process.exitCode = result.exitCode;
