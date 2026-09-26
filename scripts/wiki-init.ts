// bun run scripts/wiki-init.ts --vault-root <absolute vault path>
// Creates <vault>/wiki/ with the Brain wiki layer contract. Idempotent; never overwrites.
import { runWikiInitCli } from "../src/cli/brain-wiki-init.ts";

const result = runWikiInitCli(process.argv.slice(2));
console.log(result.output);
process.exitCode = result.exitCode;
