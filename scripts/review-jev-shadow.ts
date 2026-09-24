import { readFile, stat } from "node:fs/promises";
import { reviewShadow, ShadowReviewError, validateInput } from "../src/shadow-review/jev.ts";

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 3 || args[0] !== "--enable-external") {
    console.log(
      "Disabled. Explicit opt-in: bun run scripts/review-jev-shadow.ts --enable-external INPUT.json PRIVATE_RECEIPTS_DIR",
    );
    if (args.length > 0) process.exitCode = 2;
    return;
  }
  const inputPath = args[1] as string;
  if ((await stat(inputPath)).size > 150_000) throw new Error("input too large");
  const input: unknown = JSON.parse(await readFile(inputPath, "utf8"));
  validateInput(input);
  const receipt = await reviewShadow(input, {
    enabled: true,
    apiKey: process.env.TYPESAFE_API_KEY ?? "",
    receiptsDirectory: args[2] as string,
  });
  console.log(JSON.stringify(receipt));
  if (receipt.status === "failed") process.exitCode = 1;
}
if (import.meta.main)
  main().catch((error: unknown) => {
    if (error instanceof ShadowReviewError) console.error(error.message);
    else
      console.error(
        "Shadow review could not run; check input, credential and private receipt directory. No automatic retry.",
      );
    process.exitCode = 1;
  });
