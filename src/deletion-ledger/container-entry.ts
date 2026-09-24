import { containerConfig } from "./container-config.ts";

try {
  Object.assign(process.env, containerConfig(await Bun.file("/run/secrets/ledger.json").json()));
} catch {
  throw new Error("Container ledger configuration unavailable");
}
await import("./server.ts");
