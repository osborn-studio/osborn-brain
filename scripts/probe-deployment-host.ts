import { probeHost } from "../src/deployment/host-probe.ts";

const args = process.argv.slice(2);
try {
  if (args.length !== 2 || args[0] !== "--path" || !args[1]) throw new Error("Invalid arguments");
  console.log(JSON.stringify(probeHost(args[1]), null, 2));
} catch {
  console.error(
    "Host probe failed. Usage: bun scripts/probe-deployment-host.ts --path /existing/directory",
  );
  process.exitCode = 1;
}
