import { statfsSync } from "node:fs";
import type { LocalConsoleStore } from "../local-console/store.ts";
import type { MachineWorker } from "./worker.ts";

const POLL_MS = 30_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;
// PA-side outages. Retrying the tick never re-dispatches paid work: the worker journal resumes a
// claim by its request id, holds a job interrupted after start, and republishes a durable packet.
const TRANSIENT = new Set(["pa_unavailable", "transport_outcome_unknown"]);
const KNOWN = new Set([
  "low_disk",
  "journal_conflict",
  "receipt_invalid",
  "transport_outcome_unknown",
  "pa_unavailable",
  "scope_denied",
  "machine_disabled",
  "processing_paused",
]);

export interface RunnerHealth {
  state: "ok" | "retrying" | "paused";
  reason: string | null;
  since: string | null;
  attempts: number;
  next_attempt_at: string | null;
  last_success_at: string | null;
}
interface RunnerOptions {
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clear?: (timer: ReturnType<typeof setTimeout> | undefined) => void;
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * Fixed low-frequency sequential polling. Transient PA outages retry with bounded backoff; any
 * other error pauses durably for inspection instead of retrying model work.
 */
export function startMachineRunner(
  worker: MachineWorker,
  store: LocalConsoleStore,
  root: string,
  options: RunnerOptions = {},
) {
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const clear = options.clear ?? ((timer) => clearTimeout(timer));
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line) => console.error(line));
  const iso = () => new Date(now()).toISOString();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> = Promise.resolve();
  let attempts = 0;
  let since: string | null = null;
  let lastSuccess: string | null = null;
  let lastState: RunnerHealth["state"] = "ok";
  const report = (health: RunnerHealth) => {
    lastState = health.state;
    worker.reportRunner?.(health);
  };
  const run = () => {
    running = (async () => {
      let delay = POLL_MS;
      try {
        const space = statfsSync(root);
        if (space.bavail * space.bsize < 256 * 1024 * 1024) throw new Error("low_disk");
        const result = await worker.tick();
        if (store.isPaused()) {
          // A durable pause is never a success: the worker may have paused itself (a held
          // publication) or an operator paused it. Keep an already-recorded pause reason.
          if (result !== "paused" || lastState !== "paused") {
            const reason =
              result !== "paused"
                ? (worker.pauseReason?.() ?? "worker_hold")
                : "paused_by_operator";
            log(JSON.stringify({ component: "pa-machine", state: "paused", reason, at: iso() }));
            report({
              state: "paused",
              reason,
              since: iso(),
              attempts,
              next_attempt_at: null,
              last_success_at: lastSuccess,
            });
          }
        } else {
          attempts = 0;
          since = null;
          lastSuccess = iso();
          report({
            state: "ok",
            reason: null,
            since: null,
            attempts: 0,
            next_attempt_at: null,
            last_success_at: lastSuccess,
          });
        }
      } catch (error) {
        if (stopped) return;
        const message = error instanceof Error ? error.message : "";
        // No article text, tokens, provider response or exception details in service logs.
        const reason = KNOWN.has(message) ? message : "inspection_required";
        const at = iso();
        if (TRANSIENT.has(reason)) {
          attempts += 1;
          since ??= at;
          delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempts - 1));
          log(
            JSON.stringify({
              component: "pa-machine",
              state: "retrying",
              reason,
              attempt: attempts,
              retry_in_ms: delay,
              at,
            }),
          );
          report({
            state: "retrying",
            reason,
            since,
            attempts,
            next_attempt_at: new Date(now() + delay).toISOString(),
            last_success_at: lastSuccess,
          });
        } else {
          store.setPaused(true);
          log(JSON.stringify({ component: "pa-machine", state: "paused", reason, at }));
          report({
            state: "paused",
            reason,
            since: at,
            attempts,
            next_attempt_at: null,
            last_success_at: lastSuccess,
          });
        }
      } finally {
        if (!stopped) timer = schedule(run, delay);
      }
    })();
  };
  run();
  return {
    /** Resolves when the current tick (if any) has finished; for tests and orderly shutdown. */
    settled: () => running,
    async stop() {
      stopped = true;
      worker.beginDrain();
      clear(timer);
      await running;
    },
  };
}
