import { describe, expect, test } from "bun:test";

import {
  defineCanaryCommand,
  runCommandWithHardTimeout,
} from "../../src/integrations/gbrain-canary.ts";

describe("defineCanaryCommand", () => {
  test("requires a positive hard timeout", () => {
    expect(() =>
      defineCanaryCommand({
        args: ["--version"],
        executable: "bun",
        name: "version",
        timeoutMs: 0,
      }),
    ).toThrow("timeoutMs");
  });
});

describe("runCommandWithHardTimeout", () => {
  test("captures a successful command as machine-readable evidence", async () => {
    const result = await runCommandWithHardTimeout(
      defineCanaryCommand({
        args: ["-e", 'console.log("canary-ok")'],
        executable: "bun",
        name: "success",
        timeoutMs: 2_000,
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.stdout).toContain("canary-ok");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("kills a command that exceeds its hard timeout", async () => {
    const result = await runCommandWithHardTimeout(
      defineCanaryCommand({
        args: ["-e", "setTimeout(() => {}, 5_000)"],
        executable: "bun",
        name: "hang",
        timeoutMs: 50,
      }),
    );

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.durationMs).toBeLessThan(2_000);
  });

  test("redacts secret-like values from evidence output and arguments", async () => {
    const secret = ["sk", "abcdefghijklmnopqrstuvwxyz123456"].join("-");
    const result = await runCommandWithHardTimeout(
      defineCanaryCommand({
        args: ["-e", `console.log("${secret}")`],
        executable: "bun",
        name: "redaction",
        timeoutMs: 2_000,
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.stdout).toContain("[REDACTED_API_KEY]");
    expect(result.args.join(" ")).toContain("[REDACTED_API_KEY]");
  });
});
