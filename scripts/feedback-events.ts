// bun run scripts/feedback-events.ts --runtime-root <abs> [--plan <id|latest>] --out <abs.jsonl>
// WP-B4: export the §5.8 feedback-event view (PA reader events + local reading labels). Read-only.
import { runFeedbackEventsCli } from "../src/cli/brain-feedback-events.ts";

const result = await runFeedbackEventsCli(process.argv.slice(2));
console.log(result.output);
process.exitCode = result.exitCode;
