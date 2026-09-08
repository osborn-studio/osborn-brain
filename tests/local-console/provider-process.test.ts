import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ProviderProcess, spawnClaudeProcess } from "../../src/local-console/provider.ts";

const roles = ["parent", "child", "grandchild"] as const;
type Role = (typeof roles)[number];

// Each synthetic process has a safety deadline in addition to the test's finally cleanup.
// No detached children, network access, real CLI, or caller-owned files are involved.
const processFixture = `
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [script, root, role, outputMode] = process.argv.slice(1);
writeFileSync(join(root, role + ".pid"), String(process.pid));
process.stdin.resume();
const next = role === "parent" ? "child" : role === "child" ? "grandchild" : null;
if (next) {
  const child = spawn(process.execPath, [script, root, next, outputMode], {
    stdio: outputMode === "inherit" ? ["ignore", "inherit", "inherit"] : "ignore",
  });
  child.unref();
}
let sequence = 0;
setInterval(() => {
  writeFileSync(join(root, role + ".heartbeat"), String(++sequence));
  if (role === "parent" && existsSync(join(root, "exit-parent"))) process.exit(0);
}, 25);
setTimeout(() => process.exit(0), 15000);
`;

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    if (check()) return true;
    await Bun.sleep(25);
  } while (Date.now() < deadline);
  return check();
}

function readPid(root: string, role: Role): number | undefined {
  const path = join(root, `${role}.pid`);
  if (!existsSync(path)) return undefined;
  const pid = Number(readFileSync(path, "utf8"));
  return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
}

function isRunning(pid: number): boolean {
  try {
    // A zombie is already stopped; its eventual reaping is the OS parent's responsibility.
    const state = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return state.length > 0 && !state.startsWith("Z");
  } catch {
    return false;
  }
}

async function drain(stream: AsyncIterable<Uint8Array>): Promise<void> {
  try {
    for await (const _chunk of stream) {
      // Consume inherited pipes so only provider transport controls their lifetime.
    }
  } catch {
    // Explicit cancellation may destroy a pipe while it is being consumed.
  }
}

async function fixture(outputMode: "inherit" | "ignore") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "brain-provider-process-")));
  const script = join(root, "synthetic-process.mjs");
  await writeFile(script, processFixture, { mode: 0o600 });
  let processHandle: ProviderProcess | undefined;
  let settled = false;
  let stdout = Promise.resolve();
  let stderr = Promise.resolve();
  let exited = Promise.resolve();
  function runningRoles(): Role[] {
    return roles.filter((role) => {
      const pid = readPid(root, role);
      return pid !== undefined && isRunning(pid);
    });
  }
  async function cleanup() {
    // Kill only positive PIDs registered by this fixture, never the test runner's group.
    for (const role of [...roles].reverse()) {
      const pid = readPid(root, role);
      if (pid !== undefined && isRunning(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // A deadline or transport cancellation may already have stopped it.
        }
      }
    }
    processHandle?.kill();
    await Promise.race([Promise.all([exited, stdout, stderr]), Bun.sleep(3000)]);
    const stopped = await waitFor(() => runningRoles().length === 0);
    await rm(root, { recursive: true, force: true });
    if (!stopped) throw new Error("Synthetic provider cleanup did not stop its processes");
  }
  try {
    processHandle = spawnClaudeProcess({
      argv: [process.execPath, script, root, "parent", outputMode],
      stdin: "synthetic input\n",
      cwd: root,
    });
    exited = processHandle.exited.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    stdout = drain(processHandle.stdout);
    stderr = drain(processHandle.stderr);
    const ready = await waitFor(() =>
      roles.every((role) => existsSync(join(root, `${role}.heartbeat`))),
    );
    if (!ready) throw new Error("Synthetic provider process tree failed to become ready");
    return { root, processHandle, runningRoles, settled: () => settled, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

describe("real provider process ownership", () => {
  it("stops inherited child and grandchild work when the provider is killed", async () => {
    const f = await fixture("inherit");
    try {
      expect(f.runningRoles()).toEqual([...roles]);
      f.processHandle.kill();
      expect(await waitFor(f.settled)).toBe(true);
      // Settlement releases the provider slot, so it must already imply no live descendants.
      expect(f.runningRoles()).toEqual([]);
    } finally {
      await f.cleanup();
    }
  }, 15000);

  it.each(["ignore", "inherit"] as const)(
    "stops background work when the parent exits with %s descendant output",
    async (outputMode) => {
      const f = await fixture(outputMode);
      try {
        expect(f.runningRoles()).toEqual([...roles]);
        await writeFile(join(f.root, "exit-parent"), "exit", { mode: 0o600 });
        expect(await waitFor(f.settled)).toBe(true);
        expect(f.runningRoles()).toEqual([]);
      } finally {
        await f.cleanup();
      }
    },
    15000,
  );

  it("keeps another provider group alive, including after repeated kill on a closed handle", async () => {
    const target = await fixture("inherit");
    let independent: Awaited<ReturnType<typeof fixture>> | undefined;
    try {
      independent = await fixture("inherit");
      target.processHandle.kill();
      expect(await waitFor(target.settled)).toBe(true);
      expect(target.runningRoles()).toEqual([]);
      expect(independent.runningRoles()).toEqual([...roles]);
      target.processHandle.kill();
      target.processHandle.kill();
      await Bun.sleep(50);
      expect(independent.runningRoles()).toEqual([...roles]);
    } finally {
      await independent?.cleanup();
      await target.cleanup();
    }
  }, 15000);
});
