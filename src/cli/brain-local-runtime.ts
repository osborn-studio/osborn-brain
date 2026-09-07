#!/usr/bin/env bun
import {
  checkRuntime,
  PUBLIC_CONSOLE_URL,
  runtimeError,
  serveRuntime,
} from "../local-console/runtime.ts";

export function parseRuntimeArguments(args: string[]) {
  if (
    args.length !== 3 ||
    !["check", "serve"].includes(args[0] ?? "") ||
    args[1] !== "--config" ||
    !args[2]?.startsWith("/")
  )
    throw new Error("invalid_arguments");
  return { command: args[0] as "check" | "serve", configPath: args[2] };
}
interface ServeCommandOptions {
  start?: typeof serveRuntime;
  onSignal?: (signal: "SIGTERM" | "SIGINT", handler: () => void) => void;
  write?: (line: string) => void;
  writeError?: (line: string) => void;
  exit?: (code: number) => void;
}
export async function startServeCommand(configPath: string, options: ServeCommandOptions = {}) {
  const runtime = await (options.start ?? serveRuntime)(configPath);
  const onSignal = options.onSignal ?? ((signal, handler) => process.on(signal, handler));
  const write = options.write ?? console.log;
  const writeError = options.writeError ?? console.error;
  const exit = options.exit ?? process.exit;
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      const result = await runtime.shutdown();
      write(
        JSON.stringify({
          ok: !result.timed_out && result.lock_released,
          command: "serve",
          state: result.timed_out
            ? "shutdown_timeout"
            : result.lock_released
              ? "stopped"
              : "lock_changed",
        }),
      );
      exit(result.timed_out || !result.lock_released ? 1 : 0);
    } catch {
      writeError(JSON.stringify({ ok: false, error: "shutdown_failed" }));
      exit(1);
    }
  };
  onSignal("SIGTERM", shutdown);
  onSignal("SIGINT", shutdown);
  write(
    JSON.stringify({ ok: true, command: "serve", state: "listening", url: PUBLIC_CONSOLE_URL }),
  );
  return { shutdown };
}
export async function runRuntimeCli(args: string[]): Promise<void> {
  try {
    const input = parseRuntimeArguments(args);
    if (input.command === "check") {
      console.log(JSON.stringify(await checkRuntime(input.configPath)));
      return;
    }
    await startServeCommand(input.configPath);
  } catch (error) {
    const code =
      error instanceof Error && error.message === "invalid_arguments"
        ? "invalid_arguments"
        : runtimeError(error);
    console.error(JSON.stringify({ ok: false, error: code }));
    process.exitCode = 1;
  }
}
if (import.meta.main) await runRuntimeCli(process.argv.slice(2));
