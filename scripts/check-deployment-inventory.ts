import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import {
  checkInventory,
  distributedInventoryTemplate,
  inventoryTemplate,
} from "../src/deployment/inventory.ts";

// File-only input: no network calls, shell execution, or live runtime configuration.
const args = process.argv.slice(2);
try {
  if (args.length === 1 && args[0] === "--distributed-template") {
    console.log(JSON.stringify(distributedInventoryTemplate(), null, 2));
  } else if (args.length === 1 && args[0] === "--template") {
    console.log(JSON.stringify(inventoryTemplate(), null, 2));
  } else if (args.length === 1 && args[0] && !args[0].startsWith("-")) {
    // O_NONBLOCK prevents a FIFO open from waiting before fstat can reject it.
    const fd = openSync(args[0], constants.O_RDONLY | constants.O_NONBLOCK);
    let raw: string;
    try {
      if (!fstatSync(fd).isFile()) throw new Error("Expected a regular file");
      const buffer = Buffer.alloc(128 * 1024 + 1);
      let size = 0;
      while (size < buffer.length) {
        const count = readSync(fd, buffer, size, buffer.length - size, null);
        if (!count) break;
        size += count;
      }
      if (size > 128 * 1024) throw new Error("Inventory exceeds 128 KiB");
      raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
    } finally {
      closeSync(fd);
    }
    const report = checkInventory(JSON.parse(raw));
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.status === "blocked" ? 2 : 0;
  } else {
    throw new Error("Expected --template or one inventory JSON path");
  }
} catch {
  // Never echo untrusted inventory values or filesystem error messages.
  console.error(
    "Invalid or unreadable inventory. Use --distributed-template (current) or --template (legacy).",
  );
  process.exitCode = 1;
}
