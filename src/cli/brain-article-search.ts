/** Read-only article search over a local runtime root; prints the console API's JSON. */
import path from "node:path";
import {
  ArticleSearchError,
  collectSearchableArticles,
  parseArticleQuery,
  searchArticles,
} from "../local-console/article-search.ts";
import { LocalConsoleStore } from "../local-console/store.ts";

const FLAGS = new Set(["--runtime-root", "--q", "--from", "--to", "--limit"]);
const failure = (exitCode: number, code: string) => ({
  exitCode,
  output: JSON.stringify({ error: { code } }),
});

export function runArticleSearchCli(args: readonly string[]): { exitCode: number; output: string } {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (flag === undefined || value === undefined || !FLAGS.has(flag) || values.has(flag))
      return failure(2, "invalid_arguments");
    values.set(flag, value);
  }
  const root = values.get("--runtime-root");
  if (!root || !path.isAbsolute(root) || !values.has("--q")) return failure(2, "invalid_arguments");
  let store: LocalConsoleStore | undefined;
  try {
    const query = parseArticleQuery({
      q: values.get("--q"),
      from: values.get("--from"),
      to: values.get("--to"),
      limit: values.get("--limit"),
    });
    store = new LocalConsoleStore({
      path: path.join(root, "brain.sqlite"),
      snapshots: path.join(root, "sources"),
    });
    const { rows, omitted } = collectSearchableArticles(store);
    return { exitCode: 0, output: JSON.stringify(searchArticles(rows, omitted, query)) };
  } catch (error) {
    if (error instanceof ArticleSearchError) return failure(2, error.code);
    // Never echo paths or database errors; the operator inspects the runtime directly.
    return failure(1, "search_unavailable");
  } finally {
    store?.close();
  }
}
