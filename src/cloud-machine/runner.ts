import { statfsSync } from "node:fs";
import type { LocalConsoleStore } from "../local-console/store.ts";
import type { MachineWorker } from "./worker.ts";

/** Fixed low-frequency sequential polling; errors pause durably instead of retrying model work. */
export function startMachineRunner(worker: MachineWorker, store: LocalConsoleStore, root: string) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> = Promise.resolve();
  const run = () => {
    running = (async () => {
      try {
        const space = statfsSync(root);
        if (space.bavail * space.bsize < 256 * 1024 * 1024) throw new Error("low_disk");
        await worker.tick();
      } catch (error) {
        if (stopped) return;
        store.setPaused(true);
        // No article text, tokens, provider response or exception details in service logs.
        console.error(
          JSON.stringify({
            component: "pa-machine",
            state: "paused",
            reason:
              error instanceof Error &&
              [
                "low_disk",
                "journal_conflict",
                "receipt_invalid",
                "transport_outcome_unknown",
                "pa_unavailable",
                "scope_denied",
                "machine_disabled",
                "processing_paused",
              ].includes(error.message)
                ? error.message
                : "inspection_required",
          }),
        );
      } finally {
        if (!stopped) timer = setTimeout(run, 30000);
      }
    })();
  };
  run();
  return {
    async stop() {
      stopped = true;
      worker.beginDrain();
      clearTimeout(timer);
      await running;
    },
  };
}
