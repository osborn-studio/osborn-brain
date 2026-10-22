import { randomUUID } from "node:crypto";
import type { LocalConsoleStore } from "../local-console/store.ts";
import type { JobRef } from "./budget.ts";
import type { BrainModel } from "./models.ts";
import { JOURNAL_CAPACITY } from "./owners.ts";
import { machineDigest, type PaSource, validatePaSource } from "./projection.ts";
import type { RunnerHealth } from "./runner.ts";
import {
  type MachineUsage,
  PaTransportError,
  paMachineRequest,
  UUID,
  usageDigest,
} from "./transport.ts";

type Request = typeof paMachineRequest;
type State = {
  id: string;
  phase: "claiming" | "claimed" | "running" | "published" | "empty" | "held";
  job_id: string | null;
  /** The tenant this task belongs to. Records written before owners[] carry none (legacy owner). */
  user?: string;
  attempt?: number;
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
/** Journal key of a task attempt: attempt 1 keeps the historical job-id key. */
const attemptKey = (job: string, attempt: number) => (attempt === 1 ? job : `${job}-a${attempt}`);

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
        !(state.job_id === null || UUID.test(state.job_id)) ||
        !(state.user === undefined || UUID.test(state.user)) ||
        !(state.attempt === undefined || Number.isSafeInteger(state.attempt))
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
/** One tenant's budget as the worker needs it (a MachineBudget bound to that tenant). */
export interface BudgetHooks {
  status(): object;
  canStart(): boolean;
  reconcile(expected: number, accounted: number, evidence: string): void;
  markReconciliationRequired(): void;
  /** Paid calls of one attempt as PA's `usage` statement; null if none were recorded. */
  usage?(ref: JobRef, basisVersion: string): MachineUsage | null;
  /** The per-article bound this budget implies, reported to PA with every claim. */
  bound?(): { micro_cny: number; version: string };
}
export interface OwnerOptions {
  user: string;
  /** Lifetime ceiling of journal task records for this tenant (not a concurrency limit). */
  maxJobs?: number;
  budget?: BudgetHooks;
}
export interface MachineWorkerOptions {
  /** Tenants served by this host, in configuration order (spec 7.1). */
  owners?: OwnerOptions[];
  /** Legacy single-owner form; equivalent to a one-element `owners`. */
  owner?: string;
  maxJobs?: number;
  model?: BrainModel;
  /** Enable only after PA pending-feedback migration and egress rollout. */
  pendingFeedback?: boolean;
  budgetStatus?: () => object;
  budgetCanStart?: () => boolean;
  budgetReconcile?: (expected: number, accounted: number, evidence: string) => void;
  /** Durable marker that a (new) reconciliation is required; see budget migration. */
  budgetMarkReconciliationRequired?: () => void;
  /** Runs after a fence drained the tenant's work (e.g. purge the helper's plaintext intermediates). */
  drainHook?: () => Promise<void>;
  /** True once an erase of the tenant started or finished (op, tombstone): no claim, processing,
   * publication replay or feedback, and its active job is stopped locally. */
  isErasing?: (user: string) => boolean;
  store: LocalConsoleStore;
  request?: Request;
  process: (source: PaSource, context: MachineProcessorContext) => Promise<void>;
}
export interface AbortedJob {
  job_id: string;
  attempt: number;
  usage?: MachineUsage;
  usage_digest?: string;
}

/** One bounded tick. Restart never invokes a processor whose invocation already began. */
export class MachineWorker {
  readonly journal: MachineJournal;
  readonly owners: OwnerOptions[];
  readonly #request: Request;
  #busy = false;
  #stopping = false;
  /** Outbox rotation position per tenant: every published job of every tenant is eventually polled. */
  readonly #feedbackOffset = new Map<string, number>();
  /** Pending operator reconciliation per tenant (startup token), spec 7.3. */
  readonly #reconciliation = new Map<string, string>();
  readonly #fenced = new Set<string>();
  #replayTick = 0;
  #idle: Promise<void> = Promise.resolve();
  constructor(readonly options: MachineWorkerOptions) {
    this.owners = MachineWorker.normalize(options);
    if (!this.owners.length) throw new Error("invalid_owner");
    const users = new Set<string>();
    for (const owner of this.owners) {
      if (!UUID.test(owner.user) || users.has(owner.user)) throw new Error("invalid_owner");
      users.add(owner.user);
      if (
        owner.maxJobs !== undefined &&
        (!Number.isSafeInteger(owner.maxJobs) || owner.maxJobs < 1 || owner.maxJobs > 2000)
      )
        throw new Error("invalid_job_limit");
    }
    this.journal = new MachineJournal(options.store);
    this.#request = options.request ?? paMachineRequest;
  }
  static normalize(options: MachineWorkerOptions): OwnerOptions[] {
    if (options.owners) {
      if (options.owner !== undefined) throw new Error("invalid_owner");
      return options.owners.map((o) => ({ ...o }));
    }
    if (options.owner === undefined) return [];
    const budget: BudgetHooks | undefined =
      options.budgetStatus ||
      options.budgetCanStart ||
      options.budgetReconcile ||
      options.budgetMarkReconciliationRequired
        ? {
            status: options.budgetStatus ?? (() => ({})),
            canStart: options.budgetCanStart ?? (() => true),
            reconcile: options.budgetReconcile ?? (() => {}),
            markReconciliationRequired: options.budgetMarkReconciliationRequired ?? (() => {}),
          }
        : undefined;
    return [
      {
        user: options.owner,
        ...(options.maxJobs !== undefined ? { maxJobs: options.maxJobs } : {}),
        ...(budget ? { budget } : {}),
      },
    ];
  }
  #legacy: string | undefined;
  /**
   * Records without a user predate owners[]: they belong to the owner that was first when they were
   * written. That binding is persisted once (an owner list may later reorder or lose that owner).
   */
  #legacyOwner() {
    if (this.#legacy) return this.#legacy;
    const store = this.options.store;
    const saved = store.latestBridgeRecord("cloud_machine_legacy_owner", "owner")?.user;
    if (typeof saved === "string" && UUID.test(saved)) {
      this.#legacy = saved;
      return saved;
    }
    const first = (this.owners[0] as OwnerOptions).user;
    // Only worth recording when such records exist; later states always carry their user.
    if (store.latestMachineStates().some((state) => state.user === undefined))
      store.appendBridgeRecord("cloud_machine_legacy_owner", "owner", { user: first });
    this.#legacy = first;
    return first;
  }
  #userOf(state: State) {
    return state.user ?? this.#legacyOwner();
  }
  #owner(user: string) {
    const owner = this.owners.find((o) => o.user === user);
    if (!owner) throw new Error("invalid_owner");
    return owner;
  }
  /** A one-owner host keeps the historical single admission record; tenants get their own. */
  #admissionKey(user: string) {
    return `admission:${user}`;
  }
  #stoppedRecord(id: string) {
    return this.options.store.latestBridgeRecord("cloud_machine_control", id)?.stopped === true;
  }
  /** Persistent admission control: current execution completes, feedback keeps flowing.
   * With a user: that tenant's own stop OR the global switch (the master gate). The tenant key is
   * the same whatever the owner count is, so adding or removing owners never reinterprets a stop.
   * Without a user on a one-owner host the console's single switch also shows the owner's stop. */
  claimsStopped(user?: string) {
    if (this.#stoppedRecord("admission")) return true;
    if (user !== undefined) return this.#stoppedRecord(this.#admissionKey(user));
    return (
      this.owners.length === 1 &&
      this.#stoppedRecord(this.#admissionKey((this.owners[0] as OwnerOptions).user))
    );
  }
  requireBudgetReconciliation() {
    for (const owner of this.owners)
      if (owner.budget) this.#reconciliation.set(owner.user, randomUUID());
    this.setClaimsStopped(true);
  }
  /** The startup tokens an operator must present, per tenant with a budget. */
  reconciliationTokens() {
    return Object.fromEntries(this.#reconciliation);
  }
  #single(user?: string) {
    if (user !== undefined) return this.#owner(user);
    const budgeted = this.owners.filter((o) => o.budget);
    if (this.owners.length !== 1 && budgeted.length !== 1) throw new Error("invalid_control");
    return (budgeted[0] ?? this.owners[0]) as OwnerOptions;
  }
  reconcileBudget(
    startup: string,
    expected: number,
    accounted: number,
    evidence: string,
    user?: string,
  ) {
    const owner = this.#single(user);
    if (this.#busy || startup !== this.#reconciliation.get(owner.user) || !owner.budget?.reconcile)
      throw new Error("budget_reconciliation_conflict");
    owner.budget.reconcile(expected, accounted, evidence);
    this.#reconciliation.delete(owner.user);
    // Reconciliation does not itself start paid work. Resume is a separate action.
    return this.status();
  }
  /** A drained runtime (admission stopped, nothing running) may ask for a fresh operator
   * reconciliation, e.g. before a budget migration after paid work in this startup. */
  requestBudgetReconciliation(user?: string) {
    const owner = this.#single(user);
    if (this.#busy || !this.claimsStopped(owner.user) || !owner.budget)
      throw new Error("budget_reconciliation_conflict");
    owner.budget.markReconciliationRequired();
    this.#reconciliation.set(owner.user, randomUUID());
    return this.status();
  }
  setClaimsStopped(stopped: boolean, user?: string) {
    if (typeof stopped !== "boolean") throw new Error("invalid_control");
    if (user !== undefined) this.#owner(user);
    if (!stopped) {
      // Global resume needs every budget reconciled; a tenant's resume only its own.
      const pending =
        user === undefined ? this.#reconciliation.size > 0 : this.#reconciliation.has(user);
      if (pending) throw new Error("budget_reconciliation_required");
    }
    const ids =
      user !== undefined
        ? [this.#admissionKey(user)]
        : // The console's single switch on a one-owner host governs the owner too (resume clears both).
          [
            "admission",
            ...(this.owners.length === 1
              ? [this.#admissionKey((this.owners[0] as OwnerOptions).user)]
              : []),
          ];
    this.options.store.bridgeTransaction(() => {
      for (const id of ids) {
        // A global stop writes only the global key; a global resume clears every key it governs.
        if (stopped && user === undefined && id !== "admission") continue;
        if (this.#stoppedRecord(id) !== stopped)
          this.options.store.appendBridgeRecord("cloud_machine_control", id, { stopped });
      }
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
    const owners = this.owners.map((owner) => ({
      user: owner.user,
      claims_stopped: this.claimsStopped(owner.user),
      max_jobs: owner.maxJobs ?? 1,
      jobs: states.filter((s) => s.phase !== "claiming" && this.#userOf(s) === owner.user).length,
      fenced: this.#fenced.has(owner.user),
      budget_reconciliation: this.#reconciliation.get(owner.user) ?? null,
      ...(owner.budget ? { budget: owner.budget.status() } : {}),
    }));
    const first = this.owners.length === 1 ? this.owners[0] : undefined;
    return {
      active: this.#busy,
      runner: this.#runner,
      claims_stopped: this.claimsStopped(),
      // Single-owner compatibility for the console; multi-owner hosts read `owners`.
      budget_reconciliation: first ? (this.#reconciliation.get(first.user) ?? null) : null,
      ...(first?.budget ? { budget: first.budget.status() } : {}),
      owners,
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
  /**
   * Online tenant fence (erase step 0, spec 7.4): closes the tenant's admission, stops its local
   * execution without any PA call (ordinary operations are `scope_denied` during deletion), waits
   * for in-flight callbacks to drain, and reports the tasks it aborted. Confirmation means: local
   * execution stopped, async callbacks drained, sensitive memory released.
   */
  async fenceTenant(user: string): Promise<{ aborted_jobs: AbortedJob[] }> {
    const owner = this.#owner(user);
    this.#fenced.add(user);
    this.setClaimsStopped(true, user);
    await this.#idle.catch(() => {});
    // Plaintext intermediates must be gone before the fence is confirmed (keys cannot erase files).
    await this.options.drainHook?.();
    const aborted: AbortedJob[] = [];
    for (const state of this.journal.states()) {
      // A tick that was mid-flight already held its task as `tenant_erasing`; both are aborted work.
      const aborting =
        active.has(state.phase) || (state.phase === "held" && state.reason === "tenant_erasing");
      if (this.#userOf(state) !== user || !aborting || !state.job_id) continue;
      const attempt = state.attempt ?? 1;
      const usage = owner.budget?.usage?.(
        { job_id: state.job_id, attempt },
        this.#basis(owner, null),
      );
      aborted.push({
        job_id: state.job_id,
        attempt,
        ...(usage && usage.calls.length ? { usage, usage_digest: usageDigest(usage) } : {}),
      });
      if (active.has(state.phase))
        this.journal.transition(state, { ...state, phase: "held", reason: "tenant_erasing" });
    }
    return { aborted_jobs: aborted };
  }
  fenced(user: string) {
    return this.#fenced.has(user);
  }
  #basis(owner: OwnerOptions, source: PaSource | null) {
    return source?.bound?.version ?? owner.budget?.bound?.().version ?? "unbound";
  }
  async #hold(
    state: State,
    reason: string,
    report?: "invalid_source" | "validation" | "outcome_unknown" | "quota",
    recoveredJobId?: string,
    pause = false,
  ) {
    const jobId = state.job_id ?? recoveredJobId ?? null;
    const user = this.#userOf(state);
    if (jobId && report && !this.#fenced.has(user)) {
      try {
        const result = await this.#request({
          action: "report",
          job_id: jobId,
          user_id: user,
          attempt: state.attempt ?? 1,
          error_code: report,
        });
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
      this.journal.transition(state, { ...state, job_id: jobId, user, phase: "held", reason });
      if (pause) {
        this.options.store.setPaused(true);
        this.#pauseReason = reason;
      }
    });
    return "held" as const;
  }
  /** The durable publication packet of an attempt, upgrading a pre-protocol-2 packet once. */
  #packet(job: string, attempt: number, owner: OwnerOptions, source: PaSource | null) {
    const key = attemptKey(job, attempt);
    const v2 = this.journal.get("publication2", key);
    if (v2) return v2;
    const legacy = this.journal.get("publication", key);
    if (!legacy) return null;
    if (machineDigest(legacy.analysis) !== legacy.digest) throw new Error("journal_conflict");
    // A pre-protocol-2 ledger has no per-job accounting: missing evidence is unknown cost, never zero.
    // The job is held for explicit reconciliation instead of publishing an invented statement.
    const usage = owner.budget?.usage?.({ job_id: job, attempt }, this.#basis(owner, source));
    if (!usage) throw new Error("legacy_usage_unknown");
    return this.#savePacket(job, attempt, owner, legacy.analysis as Record<string, unknown>, usage);
  }
  #savePacket(
    job: string,
    attempt: number,
    owner: OwnerOptions,
    analysis: Record<string, unknown>,
    usage: MachineUsage,
  ) {
    return this.journal.put("publication2", attemptKey(job, attempt), {
      job_id: job,
      user_id: owner.user,
      attempt,
      analysis,
      usage,
      digest: machineDigest({ analysis, usage }),
    });
  }
  async #publish(job: string, attempt: number, owner: OwnerOptions, source: PaSource | null) {
    const packet = this.#packet(job, attempt, owner, source);
    if (
      !packet ||
      packet.job_id !== job ||
      packet.user_id !== owner.user ||
      machineDigest({ analysis: packet.analysis, usage: packet.usage }) !== packet.digest
    )
      throw new Error("journal_conflict");
    const receipt = await this.#request({ action: "publish", ...packet });
    if (
      receipt.job_id !== job ||
      receipt.digest !== packet.digest ||
      !UUID.test(String(receipt.receipt_id)) ||
      (receipt.usage_digest !== undefined &&
        receipt.usage_digest !== usageDigest(packet.usage as MachineUsage))
    )
      throw new Error("receipt_invalid");
    this.journal.put("publication_receipt", attemptKey(job, attempt), {
      job_id: job,
      digest: receipt.digest,
      receipt_id: receipt.receipt_id,
    });
  }
  async #feedback(owner: OwnerOptions, job?: string, replay = false) {
    const user = owner.user;
    const cursor =
      this.options.store.latestBridgeRecord("cloud_feedback_replay", user)?.after_event_id ?? null;
    const reply = await this.#request(
      replay
        ? { action: "feedback_replay", user_id: user, after_event_id: cursor }
        : job
          ? { action: "feedback_outbox", job_id: job, user_id: user }
          : { action: "feedback_pending", user_id: user },
    );
    if (!Array.isArray(reply.events) || reply.events.length > 20)
      throw new Error("feedback_invalid");
    if (replay && reply.events.some((event) => event?.user_id !== user)) {
      // Fail closed per page (spec 7.2): nothing is written and the cursor does not move. The
      // refusal is recorded once per distinct page so a stuck page cannot flood the journal.
      const page = machineDigest({
        user,
        events: reply.events.map((e: { event_id?: unknown }) => e?.event_id ?? null),
      });
      if (this.options.store.latestBridgeRecord("cloud_feedback_validation", user)?.page !== page)
        this.options.store.appendBridgeRecord("cloud_feedback_validation", user, {
          page,
          reason: "validation",
        });
      console.error(
        JSON.stringify({ component: "pa-machine-feedback", state: "page_validation_failed" }),
      );
      return;
    }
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
          event.user_id !== user ||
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
          user_id: user,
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
      this.options.store.appendBridgeRecord("cloud_feedback_replay", user, {
        after_event_id: nextCursor,
      });
  }
  /** A tenant may take a new claim: not erasing/fenced/stopped, within max_jobs and its budget. */
  #eligible(owner: OwnerOptions, states: State[]): "ok" | "limit" | "skip" {
    const user = owner.user;
    if (this.#fenced.has(user) || this.options.isErasing?.(user)) return "skip";
    if (this.claimsStopped(user)) return "skip";
    const jobs = states.filter((s) => s.phase !== "claiming" && this.#userOf(s) === user).length;
    if (jobs >= (owner.maxJobs ?? 1)) return "limit";
    if (owner.budget && !owner.budget.canStart()) {
      // One tenant's exhausted or violated budget stops only that tenant's admission.
      this.setClaimsStopped(true, user);
      return "skip";
    }
    return "ok";
  }
  /** Claim order: a tenant whose last claim outcome is unknown first, then least recently polled. */
  #rotation(): OwnerOptions[] {
    const cursors = new Map(this.options.store.claimCursors().map((c) => [c.user_id, c]));
    const rank = (o: OwnerOptions) => {
      const c = cursors.get(o.user);
      return c?.state === "claiming" ? Number.NEGATIVE_INFINITY : (c?.updated_at ?? -1);
    };
    return [...this.owners]
      .map((owner, index) => ({ owner, index }))
      .sort((a, b) => rank(a.owner) - rank(b.owner) || a.index - b.index)
      .map((x) => x.owner);
  }
  /** Journal records plus unanswered claims must stay below the journal ceiling (spec 7.3). */
  #hasCapacity(states: State[]) {
    const claiming = this.options.store.claimCursors().filter((c) => c.state === "claiming").length;
    if (states.length + claiming < JOURNAL_CAPACITY) return true;
    console.error(JSON.stringify({ component: "pa-machine", state: "journal_capacity_reached" }));
    return false;
  }
  /** A legacy `claiming` journal state becomes the tenant's claiming cursor (same request id). */
  #adoptLegacyClaims(states: State[]) {
    for (const state of states) {
      if (state.phase !== "claiming" || state.job_id !== null) continue;
      const user = this.#userOf(state);
      this.options.store.bridgeTransaction(() => {
        const cursor = this.options.store.claimCursor(user);
        if (!cursor || cursor.state !== "claiming")
          this.options.store.setClaimCursor(user, state.id, "claiming");
        this.journal.transition(state, { ...state, phase: "empty", user });
      });
    }
  }
  async tick(): Promise<"paused" | "empty" | "published" | "held" | "limit"> {
    if (this.#busy) throw new Error("worker_instance_active");
    if (this.#stopping || this.options.store.isPaused()) return "paused";
    this.#busy = true;
    let done!: () => void;
    this.#idle = new Promise<void>((resolve) => {
      done = resolve;
    });
    let processingStateId: string | null = null;
    try {
      let states = this.journal.states();
      this.#adoptLegacyClaims(states);
      states = states.filter((s) => !(s.phase === "claiming" && s.job_id === null));
      await this.#feedbackRound(states);
      if (this.#stopping || this.options.store.isPaused()) return "paused";
      let state = states.find((s) => active.has(s.phase));
      // An unfinished erase fences the tenant before anything else: its active job is stopped locally
      // (no PA call, no publication replay) so it neither runs nor blocks the other tenants.
      if (
        state &&
        (this.#fenced.has(this.#userOf(state)) || this.options.isErasing?.(this.#userOf(state)))
      ) {
        this.journal.transition(state, { ...state, phase: "held", reason: "tenant_erasing" });
        states = this.journal.states();
        state = states.find((s) => active.has(s.phase));
      }
      if (state) {
        const owner = this.#owner(this.#userOf(state));
        // Never allocate a new remote job while stopped; durable publication recovery may finish;
        // claimed-but-not-started work must await explicit resumption.
        if (
          this.claimsStopped(owner.user) &&
          (state.phase === "claiming" ||
            (state.phase === "claimed" &&
              !this.#packet(state.job_id ?? "", state.attempt ?? 1, owner, null)))
        )
          return "paused";
        processingStateId = state.id;
        return await this.#process(state, owner);
      }
      // No active task: claim for the tenants in fair order. One tick polls each eligible tenant
      // at most once and works on the first real job.
      const order = this.#rotation();
      const verdicts = new Map(order.map((o) => [o.user, this.#eligible(o, states)]));
      const eligible = order.filter((o) => verdicts.get(o.user) === "ok");
      if (!eligible.length) return [...verdicts.values()].includes("limit") ? "limit" : "paused";
      const resolving = new Set(
        this.options.store
          .claimCursors()
          .filter((c) => c.state === "claiming")
          .map((c) => c.user_id),
      );
      let capacityBlocked = false;
      const failures: unknown[] = [];
      for (const owner of eligible) {
        if (this.#stopping || this.options.store.isPaused()) return "paused";
        // The capacity gate guards NEW claims; an unanswered one already holds its slot and must
        // be able to resolve (same request id) even at the ceiling.
        if (!resolving.has(owner.user) && !this.#hasCapacity(states)) {
          capacityBlocked = true;
          continue;
        }
        let claimed: "empty" | "held" | State;
        try {
          claimed = await this.#claim(owner);
        } catch (error) {
          // One tenant's failing claim must not starve the others (multi-owner hosts only).
          if (this.owners.length === 1 || !(error instanceof PaTransportError)) throw error;
          if (["scope_denied", "machine_disabled", "protocol_required"].includes(error.code)) {
            // PA refuses this tenant outright: stop only its admission; an operator resumes it.
            this.setClaimsStopped(true, owner.user);
            console.error(
              JSON.stringify({
                component: "pa-machine",
                state: "tenant_claim_refused",
                reason: error.code,
              }),
            );
          } else failures.push(error); // transient: the cursor keeps the request id for the retry
          continue;
        }
        if (claimed === "empty") continue;
        if (claimed === "held") return "held";
        state = claimed;
        processingStateId = state.id;
        return await this.#process(state, owner);
      }
      // A transient failure of some tenant is reported once the healthy ones had their turn.
      if (failures.length) throw failures[0];
      return capacityBlocked ? "limit" : "empty";
    } catch (error) {
      return await this.#recover(error, processingStateId);
    } finally {
      this.#busy = false;
      done();
    }
  }
  async #feedbackRound(states: State[]) {
    for (const owner of this.owners) {
      if (this.#fenced.has(owner.user) || this.options.isErasing?.(owner.user)) continue;
      // Paid calls of jobs that ended without a publication are reconciled whatever the next job does.
      await this.#reportUsage(owner);
      const published = states.filter(
        (s) => s.phase === "published" && s.job_id && this.#userOf(s) === owner.user,
      );
      const position = this.#feedbackOffset.get(owner.user) ?? 0;
      this.#feedbackOffset.set(owner.user, position + 1);
      const feedbackJob = published[position % Math.max(1, published.length)]?.job_id;
      if (this.options.pendingFeedback || feedbackJob) {
        try {
          await this.#feedback(
            owner,
            this.options.pendingFeedback ? undefined : (feedbackJob ?? undefined),
          );
        } catch {
          console.error(
            JSON.stringify({ component: "pa-machine-feedback", state: "delivery_pending" }),
          );
        }
      }
      if (this.#stopping || this.options.store.isPaused()) return;
      if (this.options.pendingFeedback && this.#replayTick % 5 === 0) {
        try {
          await this.#feedback(owner, undefined, true);
        } catch {
          console.error(
            JSON.stringify({ component: "pa-machine-feedback", state: "replay_pending" }),
          );
        }
      }
    }
    this.#replayTick++;
  }
  /** A durable claim attempt for one tenant. Unknown outcomes keep the same request id. */
  async #claim(owner: OwnerOptions): Promise<"empty" | "held" | State> {
    const store = this.options.store;
    const user = owner.user;
    const cursor = store.claimCursor(user);
    const requestId = cursor?.state === "claiming" ? cursor.request_id : randomUUID();
    if (cursor?.state !== "claiming") store.setClaimCursor(user, requestId, "claiming");
    const bound = owner.budget?.bound?.();
    const reply = await this.#request({
      action: "claim",
      request_id: requestId,
      user_id: user,
      ...(this.options.model ? { model: this.options.model } : {}),
      ...(bound ? { bound_micro_cny: bound.micro_cny, bound_version: bound.version } : {}),
    });
    if (reply.job === null) {
      // PA binds this request ID only when a job exists. Idle polling consumes no journal capacity.
      store.setClaimCursor(user, requestId, "idle");
      return "empty";
    }
    let source: PaSource;
    try {
      source = validatePaSource(reply, user);
    } catch {
      const jobId = UUID.test(String(reply.job_id)) ? String(reply.job_id) : null;
      const attempt = Number.isSafeInteger(reply.attempt) ? Number(reply.attempt) : null;
      if (jobId && attempt !== null && attempt >= 1)
        await this.#request({
          action: "report",
          job_id: jobId,
          user_id: user,
          attempt,
          error_code: "invalid_source",
        });
      store.bridgeTransaction(() => {
        this.journal.transition(null, {
          id: randomUUID(),
          phase: "held",
          user,
          reason: "invalid_source",
          job_id: jobId,
          ...(attempt !== null ? { attempt } : {}),
        });
        store.setClaimCursor(user, requestId, "idle");
      });
      return "held";
    }
    let state!: State;
    store.bridgeTransaction(() => {
      // The pins of a job are immutable, so every attempt shares one source record; the store's
      // processing grant (createProcessing) finds it by job id.
      this.journal.put("source", source.job_id, {
        job_id: source.job_id,
        pins: source.pins,
        model: source.model,
        recipe: source.recipe,
        job: { id: source.job.id, user_id: source.job.user_id },
      });
      // The state record has its own id: a legacy state may already have used the request id.
      state = this.journal.transition(null, {
        id: randomUUID(),
        phase: "claimed",
        job_id: source.job_id,
        user,
        attempt: source.attempt,
      });
      store.setClaimCursor(user, requestId, "idle");
    });
    return state;
  }
  async #process(state: State, owner: OwnerOptions): Promise<"published" | "held" | "empty"> {
    const user = owner.user;
    const job = state.job_id;
    if (!job) throw new Error("journal_conflict");
    const attempt = state.attempt ?? 1;
    const key = attemptKey(job, attempt);
    // Once a packet exists, delivery recovery never calls the processor again.
    if (this.#packet(job, attempt, owner, null)) {
      await this.#publish(job, attempt, owner, null);
    } else if (state.phase === "running") {
      // A process was interrupted before a durable publication packet. Paid outcome may be unknown.
      return await this.#hold(state, "interrupted_execution", "outcome_unknown");
    } else {
      const source = validatePaSource(
        await this.#request({ action: "job", job_id: job, user_id: user }),
        user,
      );
      const pinned = this.journal.get("source", job);
      if (
        !pinned ||
        machineDigest(pinned.pins) !== machineDigest(source.pins) ||
        pinned.model !== source.model ||
        source.attempt !== attempt
      )
        throw new Error("source_conflict");
      if (source.job.state !== "claimed") {
        this.journal.transition(state, { ...state, phase: "held", reason: "remote_published" });
        return "held";
      }
      if (this.options.model && source.model !== this.options.model) {
        await this.#request({
          action: "report",
          job_id: job,
          user_id: user,
          attempt,
          error_code: "validation",
        });
        this.journal.transition(state, {
          ...state,
          phase: "held",
          reason: "model_not_configured",
        });
        return "held";
      }
      // The job's bound is pinned at enqueue. A larger worst case than PA reserved is reported
      // once; PA raises it (same reservation) and re-queues the job as the next attempt.
      const own = owner.budget?.bound?.();
      if (own && source.bound && own.micro_cny > source.bound.micro_cny) {
        const raised = await this.#request({
          action: "report",
          job_id: job,
          user_id: user,
          attempt,
          error_code: "bound_exceeded",
          bound_micro_cny: own.micro_cny,
          bound_version: own.version,
        });
        if (raised.job_id !== job) throw new Error("receipt_invalid");
        if (raised.state === "pending" && raised.attempt === attempt + 1) {
          this.journal.transition(state, { ...state, phase: "empty", reason: "bound_raised" });
          return "empty";
        }
        if (raised.state === "failed")
          return await this.#hold(state, String(raised.error_code ?? "bound_exceeded"));
        throw new Error("receipt_invalid");
      }
      const assertLive = () => {
        if (this.#stopping || this.options.store.isPaused()) throw new Error("processing_paused");
        if (this.#fenced.has(user)) throw new Error("tenant_fenced");
      };
      const checkGrant = async () => {
        assertLive();
        const fresh = validatePaSource(
          await this.#request({ action: "job", job_id: job, user_id: user }),
          user,
        );
        if (
          machineDigest(fresh.pins) !== machineDigest(source.pins) ||
          fresh.body !== source.body ||
          fresh.model !== source.model ||
          fresh.job_id !== job ||
          fresh.attempt !== attempt ||
          fresh.job.state !== "claimed"
        )
          throw new Error("source_conflict");
        assertLive();
      };
      await checkGrant();
      state = this.journal.transition(state, { ...state, phase: "running" });
      const execution_id = randomUUID();
      this.journal.put("execution", key, { job_id: job, execution_id });
      const start = await this.#request({
        action: "start",
        job_id: job,
        user_id: user,
        execution_id,
        attempt,
      });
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
          const basis = this.#basis(owner, source);
          // A budgeted owner must have a per-job accounting record by the time it publishes: a missing
          // one is unknown cost and holds the job, never a zero-spend statement. (An owner without any
          // budget cannot receive jobs from PA, which refuses to enqueue without a bound.)
          const accounted = owner.budget?.usage?.({ job_id: job, attempt }, basis);
          if (owner.budget?.usage && !accounted) throw new Error("usage_unknown");
          const usage = accounted ?? emptyUsage(basis);
          this.#savePacket(job, attempt, owner, analysis, usage);
          await this.#publish(job, attempt, owner, source);
        },
      });
      if (!this.journal.get("publication_receipt", key)) throw new Error("publication_incomplete");
    }
    this.journal.transition(state, { ...state, phase: "published" });
    return "published";
  }
  /** Reconciliation evidence for jobs that ended without publishing (spec 4, `usage_report`). */
  async #reportUsage(owner: OwnerOptions) {
    const budget = owner.budget;
    if (!budget?.usage) return;
    for (const state of this.journal.states()) {
      if (state.phase !== "held" || !state.job_id || this.#userOf(state) !== owner.user) continue;
      const attempt = state.attempt ?? 1;
      const id = attemptKey(state.job_id, attempt);
      if (this.journal.get("usage_report", id)) continue;
      const usage = budget.usage({ job_id: state.job_id, attempt }, this.#basis(owner, null));
      if (!usage || !usage.calls.length) continue;
      try {
        await this.#request({
          action: "usage_report",
          user_id: owner.user,
          job_id: state.job_id,
          attempt,
          usage,
        });
        this.journal.put("usage_report", id, {
          job_id: state.job_id,
          usage_digest: usageDigest(usage),
        });
      } catch {
        // Best effort evidence: PA keeps the reservation until it is reconciled (unknown is kept).
      }
      return; // at most one report per tick
    }
  }
  async #recover(error: unknown, processingStateId: string | null) {
    const activeState = () =>
      this.journal.states().find((s) => s.id === processingStateId && active.has(s.phase));
    if (
      error instanceof Error &&
      ["legacy_usage_unknown", "usage_unknown"].includes(error.message)
    ) {
      const state = activeState();
      if (state) return await this.#hold(state, error.message);
    }
    if (error instanceof Error && error.message === "tenant_fenced") {
      // Local stop for an erase: no PA call (ordinary operations are denied during deletion).
      const state = activeState();
      if (state) return await this.#hold(state, "tenant_erasing");
    }
    if (error instanceof Error && error.message.startsWith("budget_")) {
      const state = activeState();
      if (state) this.setClaimsStopped(true, this.#userOf(state));
      else this.setClaimsStopped(true);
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
      const state = activeState();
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
      const state = activeState();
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
        "ATTEMPT_MISMATCH",
        "SPEND_LIMIT",
        "USAGE_INVALID",
        "USAGE_CONFLICT",
        "BOUND_SOURCE_MISMATCH",
        "invalid_analysis",
        "invalid_source",
        "citation_invalid",
        "source_conflict",
        "digest_conflict",
        "input_limit",
        "invalid_request",
      ].includes(error.code)
    ) {
      const state = activeState();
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
            (state.job_id !== null &&
              this.#packet(
                state.job_id,
                state.attempt ?? 1,
                this.#owner(this.#userOf(state)),
                null,
              ) !== null)) &&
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
  }
}
const emptyUsage = (basis: string): MachineUsage => ({
  calls: [],
  total_micro_cny: 0,
  basis_version: basis,
});
