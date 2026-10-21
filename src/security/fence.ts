import { chmodSync, existsSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { usageDigest } from "../cloud-machine/transport.ts";
import type { AbortedJob, MachineWorker } from "../cloud-machine/worker.ts";
import { MachineJournal } from "../cloud-machine/worker.ts";
import { LocalConsoleStore } from "../local-console/store.ts";
import { USER_ID } from "./content-seal.ts";
import type { FenceResult } from "./erase.ts";

/**
 * Step 0 of an erase: the online tenant fence over a local control socket
 * (`<data>/control/fence.sock`, 0600). Only `tenant_fence {user}` exists on it.
 */
export const fenceSocketPath = (runtimeRoot: string) =>
  path.join(path.dirname(runtimeRoot), "control", "fence.sock");

export function startFenceServer(
  socket: string,
  worker: Pick<MachineWorker, "fenceTenant">,
  /** Evicts (and zeroes) the serving process's cached key material for the tenant. */
  forgetKeys: (user: string) => void = () => {},
) {
  if (existsSync(socket)) unlinkSync(socket);
  const server = Bun.listen<{ buffer: string }>({
    unix: socket,
    socket: {
      open(connection) {
        connection.data = { buffer: "" };
      },
      async data(connection, chunk) {
        connection.data.buffer += Buffer.from(chunk).toString();
        if (!connection.data.buffer.includes("\n")) return;
        let reply: object;
        try {
          const request = JSON.parse(connection.data.buffer.split("\n")[0] ?? "");
          if (request?.op !== "tenant_fence" || !USER_ID.test(request.user))
            throw new Error("invalid_request");
          const fenced = await worker.fenceTenant(request.user);
          // Only after the drain: nothing in this process still needs the tenant's keys.
          forgetKeys(request.user);
          reply = { ok: true, ...fenced };
        } catch {
          reply = { ok: false };
        }
        connection.write(`${JSON.stringify(reply)}\n`);
        connection.end();
      },
    },
  });
  chmodSync(socket, 0o600);
  return {
    stop() {
      server.stop(true);
      if (existsSync(socket)) unlinkSync(socket);
    },
  };
}
/** Null when no service listens (the worker is offline: step 0 is then the offline listing). */
export async function fenceViaSocket(socket: string, user: string): Promise<FenceResult | null> {
  if (!existsSync(socket)) return null;
  return await new Promise<FenceResult | null>((resolve, reject) => {
    let buffer = "";
    Bun.connect({
      unix: socket,
      socket: {
        open(connection) {
          connection.write(`${JSON.stringify({ op: "tenant_fence", user })}\n`);
        },
        data(_connection, chunk) {
          buffer += Buffer.from(chunk).toString();
        },
        close() {
          try {
            const reply = JSON.parse(buffer.split("\n")[0] ?? "");
            reply.ok === true
              ? resolve({ aborted_jobs: reply.aborted_jobs })
              : reject(new Error("fence_refused"));
          } catch {
            reject(new Error("fence_failed"));
          }
        },
        error() {
          resolve(null);
        },
        connectError() {
          resolve(null);
        },
      },
    }).catch(() => resolve(null));
  });
}
/** With the service stopped nothing can still run; the aborted tasks are read from the ledger. */
export function offlineAbortedJobs(
  databasePath: string,
  snapshots: string,
  user: string,
  basis: string,
  firstOwner: string,
): FenceResult {
  const store = new LocalConsoleStore({ path: databasePath, snapshots, readonly: true });
  try {
    const journal = new MachineJournal(store);
    // Records from before owners[] belong to the owner bound when they were written, not to whoever
    // happens to be first in today's list.
    const saved = store.latestBridgeRecord("cloud_machine_legacy_owner", "owner")?.user;
    const legacyOwner = typeof saved === "string" ? saved : firstOwner;
    const aborted: AbortedJob[] = [];
    for (const state of journal.states()) {
      const owner = state.user ?? legacyOwner;
      const unfinished =
        ["claiming", "claimed", "running"].includes(state.phase) ||
        (state.phase === "held" && state.reason === "tenant_erasing");
      if (owner !== user || !unfinished || !state.job_id) continue;
      const attempt = state.attempt ?? 1;
      const record = store.latestBridgeRecord("machine_budget_job", `${state.job_id}:${attempt}`);
      const calls = Array.isArray(record?.calls)
        ? (
            record.calls as {
              input_tokens: number;
              output_tokens: number;
              cost_micro_cny: number;
            }[]
          ).map((c) => ({
            input_tokens: c.input_tokens,
            output_tokens: c.output_tokens,
            cost_micro_cny: c.cost_micro_cny,
          }))
        : [];
      const usage = {
        calls,
        total_micro_cny: calls.reduce((sum, c) => sum + c.cost_micro_cny, 0),
        basis_version: basis,
      };
      aborted.push({
        job_id: state.job_id,
        attempt,
        ...(calls.length ? { usage, usage_digest: usageDigest(usage) } : {}),
      });
    }
    return { aborted_jobs: aborted };
  } finally {
    store.close();
  }
}

/**
 * With the service stopped, a crash may have left the helper's plaintext intermediates (article
 * Markdown, curated results, sidecars) in `curator-work` and the user's sealed intake files. Keys
 * cannot erase files, so the offline fence removes them before it confirms. Only the frozen helper
 * script stays.
 */
export function purgeStoppedWorkspaces(runtimeRoot: string, sweepUserIntake: () => number): number {
  let removed = sweepUserIntake();
  const work = path.join(runtimeRoot, "curator-work");
  if (existsSync(work))
    for (const name of readdirSync(work)) {
      if (/^curator-[a-f0-9]{64}\.py$/.test(name)) continue;
      rmSync(path.join(work, name), { recursive: true, force: true });
      removed += 1;
    }
  const provider = path.join(runtimeRoot, "provider-work");
  if (existsSync(provider))
    for (const name of readdirSync(provider)) {
      rmSync(path.join(provider, name), { recursive: true, force: true });
      removed += 1;
    }
  return removed;
}
