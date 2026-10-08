import { randomUUID } from "node:crypto";
import type { LocalConsoleStore } from "../local-console/store.ts";
import type { BrainModel } from "./models.ts";
import { machineDigest, type PaSource, validatePaSource } from "./projection.ts";
import type { RunnerHealth } from "./runner.ts";
import { PaTransportError, paMachineRequest, UUID } from "./transport.ts";

type Request = typeof paMachineRequest;
type State = {
  id: string;
  phase: "claiming" | "claimed" | "running" | "published" | "empty" | "held";
  job_id: string | null;
  reason?: string;
};
const STATE = "cloud_machine_state";
const active = new Set(["claiming", "claimed", "running"]);
function feedbackReceipt(decision: Record<string, unknown>) {
  const chars = machineDigest({ protocol: "pa-brain-machine/1-feedback-receipt", ...decision })
    .slice(0, 32)
    .split("");
  chars[12] = "8";
  chars[16] = ((Number.parseInt(chars[16] ?? "0", 16) & 3) | 8).toString(16);
  const id = chars.join("");
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

/** Private append-only machine records; no owner judgment or accepted research baseline. */
export class MachineJournal {
  constructor(readonly store: LocalConsoleStore) {}
  get(kind: string, id: string) {
    return this.store.latestBridgeRecord(`cloud_machine_${kind}`, id);
  }
  put(kind: string, id: string, value: Record<string, unknown>) {
    return this.store.bridgeTransaction(() => {
      const previous = this.get(kind, id);
      if (previous) {
        if (machineDigest(previous) !== machineDigest(value)) throw new Error("journal_conflict");
        return previous;
      }
      this.store.appendBridgeRecord(`cloud_machine_${kind}`, id, value);
      return value;
    });
  }
  states(): State[] {
    return this.store.latestMachineStates().map((value) => {
      const state = value as State;
      if (
        !UUID.test(state.id) ||
        !["claiming", "claimed", "running", "published", "held"].includes(state.phase) ||
        !(state.job_id === null || UUID.test(state.job_id))
      )
        throw new Error("journal_conflict");
      return state;
    });
  }
  transition(previous: State | null, next: State) {
    this.store.bridgeTransaction(() => {
      const current = this.get("state", next.id);
      if (machineDigest(current) !== machineDigest(previous)) throw new Error("journal_conflict");
      if (!previous && this.states().some((s) => active.has(s.phase)))
        throw new Error("worker_instance_active");
      this.store.appendBridgeRecord(STATE, next.id, next);
    });
    return next;
  }
}

export interface MachineProcessorContext {
  assertLive(): void;
  /** Call immediately before every provider execution; retain its synchronous dispatch fence. */
  checkGrant(): Promise<void>;
  /** Durably records an immutable packet before sending; verifies the exact PA receipt. */
  publish(analysis: Record<string, unknown>): Promise<void>;
}
export interface MachineWorkerOptions {
  owner: string;
  model?: BrainModel;
  maxJobs?: number;
  /** Enable only after PA pending-feedback migration and egress rollout. */
  pendingFeedback?: boolean;
  budgetStatus?: () => object;
  budgetCanStart?: () => boolean;
  budgetReconcile?: (expected: number, accounted: number, evidence: string) => void;
  /** Durable marker that a (new) reconciliation is required; see budget migration. */
  budgetMarkReconciliationRequired?: () => void;
  store: LocalConsoleStore;
  request?: Request;
  process: (source: PaSource, context: MachineProcessorContext) => Promise<void>;
}

/** One bounded tick. Restart never invokes a processor whose invocation already began. */
export class MachineWorker {
  readonly journal: MachineJournal;
  readonly #request: Request;
  #busy = false;
  #stopping = false;
  #feedbackOffset = 0;
  #reconciliation: string | null = null;
  #replayTick = 0;
  constructor(readonly options: MachineWorkerOptions) {
    if (!UUID.test(options.owner)) throw new Error("invalid_owner");
    if (
      options.maxJobs !== undefined &&
      (!Number.isSafeInteger(options.maxJobs) || options.maxJobs < 1 || options.maxJobs > 2000)
    )
      throw new Error("invalid_job_limit");
    this.journal = new MachineJournal(options.store);
    this.#request = options.request ?? paMachineRequest;
  }
  /** Persistent admission control: current execution completes, feedback keeps flowing. */
  claimsStopped() {
    return (
      this.options.store.latestBridgeRecord("cloud_machine_control", "admission")?.stopped === true
    );
  }
  requireBudgetReconciliation() {
    this.#reconciliation = randomUUID();
    this.setClaimsStopped(true);
  }
  reconcileBudget(startup: string, expected: number, accounted: number, evidence: string) {
    if (this.#busy || startup !== this.#reconciliation || !this.options.budgetReconcile)
      throw new Error("budget_reconciliation_conflict");
    this.options.budgetReconcile(expected, accounted, evidence);
    this.#reconciliation = null;
    // Reconciliation does not itself start paid work. Resume is a separate action.
    return this.status();
  }
  /** A drained runtime (admission stopped, nothing running) may ask for a fresh operator
   * reconciliation, e.g. before a budget migration after paid work in this startup. */
  requestBudgetReconciliation() {
    if (this.#busy || !this.claimsStopped() || !this.options.budgetReconcile)
      throw new Error("budget_reconciliation_conflict");
    this.options.budgetMarkReconciliationRequired?.();
    this.#reconciliation = randomUUID();
    return this.status();
  }
  setClaimsStopped(stopped: boolean) {
    if (!stopped && this.#reconciliation) throw new Error("budget_reconciliation_required");
    if (typeof stopped !== "boolean") throw new Error("invalid_control");
    this.options.store.bridgeTransaction(() => {
      if (this.claimsStopped() !== stopped)
        this.options.store.appendBridgeRecord("cloud_machine_control", "admission", { stopped });
    });
  }
  beginDrain() {
    this.#stopping = true;
  }
  #runner: RunnerHealth | null = null;
  #pauseReason: string | null = null;
  /** Reason of the last pause this worker applied itself (a held publication), if any. */
  pauseReason() {
    return this.#pauseReason;
  }
  /** Latest runner health (retry/pause reason and times) for the operator console. */
  reportRunner(health: RunnerHealth) {
    this.#runner = health;
  }
  status() {
    const states = this.journal.states();
    return {
      active: this.#busy,
      runner: this.#runner,
      claims_stopped: this.claimsStopped(),
      budget_reconciliation: this.#reconciliation,
      ...(this.options.budgetStatus ? { budget: this.options.budgetStatus() } : {}),
      states: [
        ...states.filter((s) => active.has(s.phase)),
        ...states.filter((s) => s.phase === "held").slice(-49),
      ],
      published: states.filter((s) => s.phase === "published").length,
      held: states.filter((s) => s.phase === "held").length,
    };
  }
  abandon(id: string) {
    if (this.#busy || this.#stopping || !this.options.store.isPaused())
      throw new Error("control_busy");
    const state = this.journal.states().find((s) => s.id === id && active.has(s.phase));
    if (!state) throw new Error("invalid_read_id");
    this.journal.transition(state, { ...state, phase: "held", reason: "operator_abandoned" });
    return this.status();
  }
  async #hold(
    state: State,
    reason: string,
    report?: "invalid_source" | "validation" | "outcome_unknown" | "quota",
    recoveredJobId?: string,
    pause = false,
  ) {
    const jobId = state.job_id ?? recoveredJobId ?? null;
    if (jobId && report) {
      try {
        const result = await this.#request({ action: "report", job_id: jobId, error_code: report });
        if (result.job_id !== jobId || result.state !== "failed" || result.error_code !== report)
          throw new Error("receipt_invalid");
      } catch (error) {
        if (
          !(error instanceof PaTransportError) ||
          !["BRAIN_REPORT_CONFLICT", "BRAIN_NOT_FOUND", "BRAIN_SOURCE_OR_GRANT_HELD"].includes(
            error.code,
          )
        )
          throw error;
      }
    }
    this.options.store.bridgeTransaction(() => {
      this.journal.transition(state, { ...state, job_id: jobId, phase: "held", reason });
      if (pause) {
        this.options.store.setPaused(true);
        this.#pauseReason = reason;
      }
    });
    return "held" as const;
  }
  async #publish(job: string) {
    const packet = this.journal.get("publication", job);
    if (!packet || packet.job_id !== job || machineDigest(packet.analysis) !== packet.digest)
      throw new Error("journal_conflict");
    const receipt = await this.#request({ action: "publish", ...packet });
    if (
      receipt.job_id !== job ||
      receipt.digest !== packet.digest ||
      !UUID.test(String(receipt.receipt_id))
    )
      throw new Error("receipt_invalid");
    this.journal.put("publication_receipt", job, {
      job_id: job,
      digest: receipt.digest,
      receipt_id: receipt.receipt_id,
    });
  }
  async #feedback(job?: string, replay = false) {
    const cursor =
      this.options.store.latestBridgeRecord("cloud_feedback_replay", this.options.owner)
        ?.after_event_id ?? null;
    const reply = await this.#request(
      replay
        ? { action: "feedback_replay", after_event_id: cursor }
        : job
          ? { action: "feedback_outbox", job_id: job }
          : { action: "feedback_pending" },
    );
    if (!Array.isArray(reply.events) || reply.events.length > 20)
      throw new Error("feedback_invalid");
    let failed = false;
    let last = cursor;
    for (const event of reply.events) {
      if (this.#stopping) {
        failed = true;
        break;
      }
      try {
        if (
          !event ||
          !UUID.test(event.job_id) ||
          (job !== undefined && event.job_id !== job) ||
          event.user_id !== this.options.owner ||
          !UUID.test(event.event_id) ||
          !Number.isSafeInteger(event.revision) ||
          event.revision < 1 ||
          !["useful", "not_useful", "needs_correction"].includes(event.value)
        )
          throw new Error("feedback_invalid");
        const decision = {
          event_id: event.event_id,
          job_id: event.job_id,
          user_id: event.user_id,
          revision: event.revision,
          value: event.value,
        };
        if (
          replay &&
          (!UUID.test(event.receipt_id) || (last !== null && event.event_id <= String(last)))
        )
          throw new Error("feedback_invalid");
        this.journal.put("feedback", event.event_id, decision);
        if (replay) {
          this.journal.put("feedback_receipt", event.event_id, {
            event_id: event.event_id,
            receipt_id: event.receipt_id,
            job_id: event.job_id,
          });
          last = event.event_id;
          continue;
        }
        const prior = this.journal.get("feedback_receipt", event.event_id);
        const local =
          prior ??
          this.journal.put("feedback_receipt", event.event_id, {
            event_id: event.event_id,
            receipt_id: feedbackReceipt(decision),
            job_id: event.job_id,
          });
        const receipt = await this.#request({
          action: "feedback_ack",
          job_id: event.job_id,
          event_id: event.event_id,
          receipt_id: local.receipt_id,
        });
        if (receipt.event_id !== event.event_id || receipt.receipt_id !== local.receipt_id)
          throw new Error("receipt_invalid");
      } catch {
        if (
          replay &&
          event &&
          UUID.test(event.event_id) &&
          (last === null || event.event_id > String(last))
        ) {
          this.journal.put("feedback_replay_error", event.event_id, {
            event_id: event.event_id,
            reason: "requires_review",
          });
          last = event.event_id;
        } else if (replay) failed = true;
        // Keep the failed event pending while delivering the rest of this page.
        console.error(
          JSON.stringify({ component: "pa-machine-feedback", state: "event_delivery_pending" }),
        );
      }
    }
    const nextCursor = reply.events.length ? last : null;
    if (replay && !failed && nextCursor !== cursor)
      this.options.store.appendBridgeRecord("cloud_feedback_replay", this.options.owner, {
        after_event_id: nextCursor,
      });
  }
  async tick(): Promise<"paused" | "empty" | "published" | "held" | "limit"> {
    if (this.#busy) throw new Error("worker_instance_active");
    if (this.#stopping || this.options.store.isPaused()) return "paused";
    this.#busy = true;
    let processingStateId: string | null = null;
    try {
      const states = this.journal.states();
      const published = states.filter((s) => s.phase === "published" && s.job_id);
      const feedbackJob = published[this.#feedbackOffset++ % Math.max(1, published.length)]?.job_id;
      if (this.options.pendingFeedback || feedbackJob) {
        try {
          await this.#feedback(
            this.options.pendingFeedback ? undefined : (feedbackJob ?? undefined),
          );
        } catch {
          console.error(
            JSON.stringify({ component: "pa-machine-feedback", state: "delivery_pending" }),
          );
        }
      }
      if (this.#stopping || this.options.store.isPaused()) return "paused";
      if (this.options.pendingFeedback && this.#replayTick++ % 5 === 0) {
        try {
          await this.#feedback(undefined, true);
        } catch {
          console.error(
            JSON.stringify({ component: "pa-machine-feedback", state: "replay_pending" }),
          );
        }
      }
      let state = states.find((s) => active.has(s.phase));
      // Never allocate a new remote job while stopped; durable publication recovery may finish;
      // claimed-but-not-started work must await explicit resumption. An unbound claim stays frozen.
      if (
        this.claimsStopped() &&
        (!state ||
          state.phase === "claiming" ||
          (state.phase === "claimed" && !this.journal.get("publication", state.job_id ?? "")))
      )
        return "paused";
      if (
        !state &&
        states.filter((s) => s.phase !== "claiming").length >= (this.options.maxJobs ?? 1)
      )
        return "limit";
      if (
        (!state || state.phase === "claiming") &&
        this.options.budgetCanStart &&
        !this.options.budgetCanStart()
      ) {
        this.setClaimsStopped(true);
        return "paused";
      }
      if (!state)
        state = this.journal.transition(null, {
          id: randomUUID(),
          phase: "claiming",
          job_id: null,
        });
      processingStateId = state.id;
      if (state.phase === "claiming") {
        const reply = await this.#request({
          action: "claim",
          request_id: state.id,
          ...(this.options.model ? { model: this.options.model } : {}),
        });
        if (reply.job === null) {
          // PA binds this same request ID only when a job exists. Idle polling writes nothing further.
          return "empty";
        }
        let source: PaSource;
        try {
          source = validatePaSource(reply, this.options.owner);
        } catch {
          if (UUID.test(String(reply.job_id)))
            await this.#request({
              action: "report",
              job_id: reply.job_id,
              error_code: "invalid_source",
            });
          this.journal.transition(state, {
            ...state,
            phase: "held",
            reason: "invalid_source",
            job_id: UUID.test(String(reply.job_id)) ? String(reply.job_id) : null,
          });
          return "held";
        }
        this.journal.put("source", source.job_id, {
          job_id: source.job_id,
          pins: source.pins,
          model: source.model,
          recipe: source.recipe,
          job: { id: source.job.id, user_id: source.job.user_id },
        });
        state = this.journal.transition(state, {
          ...state,
          phase: "claimed",
          job_id: source.job_id,
        });
      }
      const job = state.job_id;
      if (!job) throw new Error("journal_conflict");
      // Once a packet exists, delivery recovery never calls the processor again.
      if (this.journal.get("publication", job)) {
        await this.#publish(job);
      } else if (state.phase === "running") {
        // A process was interrupted before a durable publication packet. Paid outcome may be unknown.
        return await this.#hold(state, "interrupted_execution", "outcome_unknown");
      } else {
        const source = validatePaSource(
          await this.#request({ action: "job", job_id: job }),
          this.options.owner,
        );
        const pinned = this.journal.get("source", job);
        if (
          !pinned ||
          machineDigest(pinned.pins) !== machineDigest(source.pins) ||
          pinned.model !== source.model
        )
          throw new Error("source_conflict");
        if (source.job.state !== "claimed") {
          this.journal.transition(state, { ...state, phase: "held", reason: "remote_published" });
          return "held";
        }
        if (this.options.model && source.model !== this.options.model) {
          await this.#request({ action: "report", job_id: job, error_code: "validation" });
          this.journal.transition(state, {
            ...state,
            phase: "held",
            reason: "model_not_configured",
          });
          return "held";
        }
        const assertLive = () => {
          if (this.#stopping || this.options.store.isPaused()) throw new Error("processing_paused");
        };
        const checkGrant = async () => {
          assertLive();
          const fresh = validatePaSource(
            await this.#request({ action: "job", job_id: job }),
            this.options.owner,
          );
          if (
            machineDigest(fresh.pins) !== machineDigest(source.pins) ||
            fresh.body !== source.body ||
            fresh.model !== source.model ||
            fresh.job_id !== job ||
            fresh.job.state !== "claimed"
          )
            throw new Error("source_conflict");
          assertLive();
        };
        await checkGrant();
        state = this.journal.transition(state, { ...state, phase: "running" });
        const execution_id = randomUUID();
        this.journal.put("execution", job, { job_id: job, execution_id });
        const start = await this.#request({ action: "start", job_id: job, execution_id });
        if (start.job_id !== job || start.execution_id !== execution_id)
          throw new Error("receipt_invalid");
        await this.options.process(source, {
          assertLive,
          checkGrant,
          publish: async (analysis) => {
            if (
              analysis.job_id !== job ||
              machineDigest(analysis.pins) !== machineDigest(source.pins)
            )
              throw new Error("source_conflict");
            this.journal.put("publication", job, {
              job_id: job,
              analysis,
              digest: machineDigest(analysis),
            });
            await this.#publish(job);
          },
        });
        if (!this.journal.get("publication_receipt", job))
          throw new Error("publication_incomplete");
      }
      this.journal.transition(state, { ...state, phase: "published" });
      return "published";
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("budget_")) {
        this.setClaimsStopped(true);
        const state = this.journal
          .states()
          .find((s) => s.id === processingStateId && active.has(s.phase));
        if (state)
          return await this.#hold(
            state,
            "budget_held",
            error.message === "budget_ledger_unavailable" ||
              error.message === "budget_dispatch_replay"
              ? "outcome_unknown"
              : "quota",
          );
      }
      if (
        error instanceof Error &&
        !(error instanceof PaTransportError) &&
        ["processing_validation_failed", "model_outcome_unknown"].includes(error.message)
      ) {
        const state = this.journal
          .states()
          .find((s) => s.id === processingStateId && active.has(s.phase));
        if (state)
          return await this.#hold(
            state,
            error.message,
            error.message === "model_outcome_unknown" ? "outcome_unknown" : "validation",
          );
      }
      if (
        error instanceof Error &&
        !(error instanceof PaTransportError) &&
        ["invalid_pa_source", "source_conflict"].includes(error.message)
      ) {
        const state = this.journal
          .states()
          .find((s) => s.id === processingStateId && active.has(s.phase));
        if (state?.job_id) {
          return await this.#hold(
            state,
            error.message,
            state.phase === "running" ? "outcome_unknown" : "invalid_source",
          );
        }
      }
      if (
        error instanceof PaTransportError &&
        [
          "BRAIN_SOURCE_OR_GRANT_HELD",
          "BRAIN_NOT_FOUND",
          "BRAIN_START_CONFLICT",
          "BRAIN_REPORT_CONFLICT",
          "BRAIN_INVALID_ANALYSIS",
          "BRAIN_PUBLICATION_CONFLICT",
          "BRAIN_NOT_STARTED",
          "invalid_analysis",
          "invalid_source",
          "citation_invalid",
          "source_conflict",
          "digest_conflict",
          "input_limit",
          "invalid_request",
        ].includes(error.code)
      ) {
        const state = this.journal
          .states()
          .find((s) => s.id === processingStateId && active.has(s.phase));
        if (state)
          return await this.#hold(
            state,
            error.code,
            error.code === "BRAIN_START_CONFLICT"
              ? "outcome_unknown"
              : [
                    "BRAIN_INVALID_ANALYSIS",
                    "invalid_analysis",
                    "citation_invalid",
                    "source_conflict",
                    "digest_conflict",
                    "input_limit",
                  ].includes(error.code)
                ? "validation"
                : undefined,
            error.jobId,
            (state.phase === "running" ||
              (state.job_id !== null && this.journal.get("publication", state.job_id) !== null)) &&
              [
                "BRAIN_INVALID_ANALYSIS",
                "BRAIN_PUBLICATION_CONFLICT",
                "BRAIN_NOT_STARTED",
                "invalid_analysis",
                "citation_invalid",
                "source_conflict",
                "digest_conflict",
                "input_limit",
                "invalid_request",
              ].includes(error.code),
          );
        return "held";
      }
      throw error;
    } finally {
      this.#busy = false;
    }
  }
}
