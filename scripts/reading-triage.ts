// bun run scripts/reading-triage.ts export --runtime-root <abs> [--plan <id|latest>] --out <abs.json>
// bun run scripts/reading-triage.ts compare --runtime-root <abs> --plan <id> --items <abs.json> --answers <abs.json> --out <abs.json>
// WP-B4 reading triage: policy-gated export for Alpha's Jev shadow and the comparison report. Read-only.
import { runReadingTriageCli } from "../src/cli/brain-reading-triage.ts";

const result = await runReadingTriageCli(process.argv.slice(2));
console.log(result.output);
process.exitCode = result.exitCode;
