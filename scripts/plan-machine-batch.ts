import { planMachineBatch } from "../src/cloud-machine/preflight.ts";

/** Read an explicitly supplied private snapshot on stdin; never opens a network connection. */
async function main() {
  if (process.argv.length !== 2) throw new Error("invalid_arguments");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of Bun.stdin.stream()) {
    size += chunk.byteLength;
    if (size > 64 * 1024 * 1024) throw new Error("input_limit");
    chunks.push(chunk);
  }
  const input: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
  if (!Array.isArray(input)) throw new Error("invalid_batch");
  const rows = planMachineBatch(input);
  process.stdout.write(
    `${JSON.stringify({ schema_version: 1, mode: "dry_run", authorization: false, rows })}\n`,
  );
}
if (import.meta.main)
  main().catch(() => {
    // Do not log parse failures containing private original text.
    console.error("Batch planning failed: check input shape, source snapshot and 64 MiB limit.");
    process.exitCode = 1;
  });
