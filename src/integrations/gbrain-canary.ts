const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

export interface CanaryCommandInput {
  args: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  executable: string;
  maxOutputBytes?: number;
  name: string;
  timeoutMs: number;
}

export interface CanaryCommand extends CanaryCommandInput {
  maxOutputBytes: number;
}

export interface CanaryCommandResult {
  args: string[];
  durationMs: number;
  exitCode: number;
  name: string;
  stderr: string;
  stdout: string;
  timedOut: boolean;
  timeoutMs: number;
}

export function defineCanaryCommand(input: CanaryCommandInput): CanaryCommand {
  if (!input.name.trim()) {
    throw new Error("Canary command name must not be empty");
  }
  if (!input.executable.trim()) {
    throw new Error("Canary command executable must not be empty");
  }
  if (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0) {
    throw new Error("Canary command timeoutMs must be a positive integer");
  }

  const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new Error("Canary command maxOutputBytes must be a positive integer");
  }

  return { ...input, args: [...input.args], maxOutputBytes };
}

export async function runCommandWithHardTimeout(
  command: CanaryCommand,
): Promise<CanaryCommandResult> {
  const startedAt = performance.now();
  const env = command.env
    ? Object.fromEntries(
        Object.entries(command.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      )
    : undefined;

  const subprocess = Bun.spawn([command.executable, ...command.args], {
    ...(command.cwd ? { cwd: command.cwd } : {}),
    ...(env ? { env } : {}),
    stderr: "pipe",
    stdout: "pipe",
  });

  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    subprocess.kill(9);
  }, command.timeoutMs);

  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      subprocess.exited,
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text(),
    ]);

    return {
      args: command.args.map((arg) => sanitizeAndBoundOutput(arg, command.maxOutputBytes)),
      durationMs: Math.round(performance.now() - startedAt),
      exitCode,
      name: command.name,
      stderr: sanitizeAndBoundOutput(stderr, command.maxOutputBytes),
      stdout: sanitizeAndBoundOutput(stdout, command.maxOutputBytes),
      timedOut,
      timeoutMs: command.timeoutMs,
    };
  } finally {
    clearTimeout(timeout);
  }
}

function sanitizeAndBoundOutput(value: string, maxBytes: number): string {
  const redacted = value
    .replace(
      /\b(OPENAI_API_KEY|ANTHROPIC_API_KEY|ZEROENTROPY_API_KEY|VOYAGE_API_KEY)\s*[=:]\s*\S+/gi,
      "$1=[REDACTED]",
    )
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]")
    .replace(/postgres(?:ql)?:\/\/[^\s@]+@/gi, "postgresql://[REDACTED_CREDENTIALS]/");

  const bytes = new TextEncoder().encode(redacted);
  if (bytes.byteLength <= maxBytes) {
    return redacted;
  }

  const bounded = new TextDecoder().decode(bytes.slice(0, maxBytes));
  return `${bounded}\n[output truncated at ${maxBytes} bytes]`;
}
