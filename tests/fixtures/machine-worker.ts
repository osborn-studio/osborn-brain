import path from "node:path";
import { machineProcessor } from "../../src/cloud-machine/processor.ts";
import type { paMachineRequest } from "../../src/cloud-machine/transport.ts";
import { MachineWorker } from "../../src/cloud-machine/worker.ts";
import type { machineFixture } from "./machine-pipeline.ts";

/** Drives one claimed PA job through a real MachineWorker + processor (fake PA), then a feedback round. */
export async function runWorker(f: ReturnType<typeof machineFixture>, feedback = false) {
  const calls: Record<string, unknown>[] = [];
  const source = f.source;
  const request: typeof paMachineRequest = async (input) => {
    calls.push(structuredClone(input));
    switch (input.action) {
      case "claim":
        return calls.filter((c) => c.action === "claim").length === 1
          ? { ok: true, ...source }
          : { ok: true, user_id: source.user_id, job: null };
      case "job":
        return { ok: true, ...source };
      case "start":
        return { ok: true, job_id: source.job_id, execution_id: input.execution_id };
      case "publish":
        return {
          ok: true,
          job_id: source.job_id,
          receipt_id: "99999999-9999-4999-8999-999999999999",
          digest: input.digest,
        };
      case "feedback_outbox":
        return {
          ok: true,
          events: feedback
            ? [
                {
                  event_id: "77777777-7777-4777-8777-777777777777",
                  job_id: source.job_id,
                  user_id: source.user_id,
                  revision: 1,
                  value: "needs_correction",
                },
              ]
            : [],
        };
      case "feedback_ack":
        return { ok: true, event_id: input.event_id, receipt_id: input.receipt_id };
      case "feedback_replay":
        return { ok: true, events: [] };
      default:
        throw new Error(`unexpected ${String(input.action)}`);
    }
  };
  const sealedRoot =
    f.options.sealedIntakeRoot ?? path.join(path.dirname(f.options.intakeRoot), "sealed");
  const worker = new MachineWorker({
    owners: [{ user: source.user_id, maxJobs: 5 }],
    store: f.store,
    request,
    process: machineProcessor({
      ...f.options,
      sealedIntakeRoot: sealedRoot,
    }),
  });
  const first = await worker.tick();
  const second = await worker.tick(); // feedback outbox of the published job
  return { first, second, worker, calls };
}
