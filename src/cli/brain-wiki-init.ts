/** Scaffold the Brain-owned `wiki/` layer inside an Obsidian vault. Idempotent; never overwrites. */
import path from "node:path";
import { initWikiLayer, WikiLayerError } from "../wiki/layout.ts";

const failure = (exitCode: number, code: string) => ({
  exitCode,
  output: JSON.stringify({ error: { code } }),
});

export function runWikiInitCli(args: readonly string[]): { exitCode: number; output: string } {
  if (args.length !== 2 || args[0] !== "--vault-root") return failure(2, "invalid_arguments");
  const vaultRoot = args[1];
  if (vaultRoot === undefined || vaultRoot === "" || !path.isAbsolute(vaultRoot))
    return failure(2, "invalid_arguments");
  try {
    return { exitCode: 0, output: JSON.stringify(initWikiLayer({ vaultRoot })) };
  } catch (error) {
    if (error instanceof WikiLayerError) return failure(1, error.code);
    // Filesystem failures are reported by code only; paths and OS messages stay out of stdout.
    return failure(1, "wiki_init_failed");
  }
}
