import { startConsole } from "../local-console/server.ts";
import { createPolicyConsole, createPolicyTransport } from "../recommendation/control-console.ts";

const endpoint = process.env.BRAIN_POLICY_CONTROL_URL ?? "";
const token = process.env.BRAIN_POLICY_CONTROL_TOKEN ?? "";
const port = Number(process.env.BRAIN_POLICY_CONSOLE_PORT ?? "43219");
const server = startConsole({
  port,
  extension: createPolicyConsole(createPolicyTransport(endpoint, token)),
});
console.log(
  `Brain reading policy: http://127.0.0.1:${server.port}/reading-policy (loopback only; SSH tunnel for cloud)`,
);
