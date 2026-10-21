import { hashBytes } from "../capture/local-source.ts";
import { collectSearchableArticles, parseArticleQuery, searchArticles } from "./article-search.ts";
import type { FixedBackupControl } from "./backup-control.ts";
import type { ImaInbox } from "./ima-inbox.ts";
import type { InboxView } from "./inbox-types.ts";
import type { ArticlePipeline, PipelineInput } from "./pipeline.ts";
import type { ArticleReader } from "./reader.ts";
import { ReadingPlanner } from "./reading-plan.ts";
import type { ReadingFeedbackInput, ReadingPlanInput } from "./reading-types.ts";
import {
  boundedText,
  controlId,
  exactKeys,
  type LocalConsoleStore,
  type OwnerJudgmentInput,
  type WikiRevisionInput,
} from "./store.ts";

/** Optional tenant selector of the machine controls (`?user=` on a multi-owner host). */
function machineUser(user: unknown) {
  if (
    user !== undefined &&
    (typeof user !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(user))
  )
    throw new Error("invalid_input");
}
export interface BatchInput {
  version_ids: string[];
  question: string;
  revision: string;
  policy: { sensitivity: "public"; provider_policy: "cloud_allowed" };
}
export interface ControlOptions {
  /** Trusted runtime mode; HTTP callers cannot enable this capability. */
  cloudMachineMode?: boolean;
  machineControl?: {
    status(): object;
    abandon(id: string): object;
    setClaimsStopped?(stopped: boolean, user?: string): void;
    requestBudgetReconciliation?(user?: string): unknown;
    reconcileBudget?(
      startup: string,
      expected: number,
      accounted: number,
      evidence: string,
      user?: string,
    ): object;
  };
  defaultModel?: string;
  store: LocalConsoleStore;
  pipeline: ArticlePipeline | ((input: PipelineInput) => ArticlePipeline);
  reader: ArticleReader;
  backupControl?: FixedBackupControl;
  inbox?: Pick<ImaInbox, "view" | "scan" | "source">;
}
interface Work {
  input: PipelineInput;
  batchId: string;
  onlyJobId?: string;
}

/** One process-owned sequential queue. No HTTP request/signal owns the worker lifetime. */
export class ConsoleControl {
  readonly #options: ControlOptions;
  readonly #reading: ReadingPlanner;
  readonly #queue: Work[] = [];
  #working: Promise<void> | null = null;
  #current: Work | null = null;
  #draining = false;
  #lastError: "dependency_unavailable" | null = null;
  constructor(options: ControlOptions) {
    this.#options = { ...options };
    this.#reading = new ReadingPlanner(options.store);
  }

  latestReadingPlan() {
    return this.#reading.latest();
  }
  readingPlan(id: string) {
    return this.#reading.view(id);
  }
  readingSource(planId: string, versionId: string) {
    return this.#reading.source(planId, versionId);
  }
  createReadingPlan(input: ReadingPlanInput) {
    if (this.#draining) throw new Error("control_busy");
    return this.#reading.create(input);
  }
  saveReadingFeedback(input: ReadingFeedbackInput) {
    if (this.#draining) throw new Error("control_busy");
    return this.#reading.feedback(input);
  }

  #pipeline(input: PipelineInput): ArticlePipeline {
    const pipeline = this.#options.pipeline;
    return typeof pipeline === "function" ? pipeline(input) : pipeline;
  }
  batch(input: BatchInput) {
    if (this.#options.cloudMachineMode) throw new Error("cloud_machine_only");
    if (this.#draining) throw new Error("control_busy");
    exactKeys(input, ["version_ids", "question", "revision", "policy"]);
    exactKeys(input.policy, ["sensitivity", "provider_policy"]);
    if (input.policy.sensitivity !== "public" || input.policy.provider_policy !== "cloud_allowed")
      throw new Error("invalid_input");
    boundedText(input.question);
    controlId(input.revision);
    if (
      !Array.isArray(input.version_ids) ||
      !input.version_ids.length ||
      input.version_ids.length > 5 ||
      new Set(input.version_ids).size !== input.version_ids.length
    )
      throw new Error("invalid_input");
    if (this.#queue.length > 95) throw new Error("control_busy");
    const requests: PipelineInput[] = input.version_ids.map((version_id) => ({
      version_id,
      question: input.question,
      revision: input.revision,
      policy: {
        sensitivity: input.policy.sensitivity,
        provider_policy: input.policy.provider_policy,
      },
      redactionApplied: false,
      ...(this.#options.defaultModel ? { model: this.#options.defaultModel } : {}),
    }));
    const plans = requests.map((request) => this.#pipeline(request).plan(request));
    const batchId = `cbatch_${hashBytes(JSON.stringify(requests))}`;
    const jobs = this.#options.store.registerProcessingBatch(plans, batchId);
    for (const request of requests) this.#enqueue({ input: request, batchId });
    this.#options.store.setPaused(false);
    this.#kick();
    return {
      batch_id: batchId,
      job_ids: jobs.map((job) => job.job_id),
      budget: this.#options.store.budgetSummary(batchId),
    };
  }
  inbox(): InboxView {
    return (
      this.#options.inbox?.view() ?? {
        items: [],
        scan: {
          configured: false,
          state: "idle",
          last_scan_at: null,
          error_class: null,
          discovered: 0,
          imported: 0,
          unchanged: 0,
          waiting_stable: 0,
          excluded: 0,
          failed: 0,
          issues: [],
        },
      }
    );
  }
  scanInbox(body: unknown) {
    if (this.#draining) throw new Error("control_busy");
    exactKeys(body, []);
    if (!this.#options.inbox) throw new Error("inbox_unavailable");
    // Scanner retains its single in-flight promise and exposes errors in view().
    // An HTTP disconnect never restarts the scan or dispatches model work.
    void this.#options.inbox.scan().catch(() => {});
    return { accepted: true };
  }
  inboxSource(id: string) {
    if (!/^inb_[a-f0-9]{64}$/.test(id)) throw new Error("invalid_read_id");
    if (!this.#options.inbox) throw new Error("inbox_unavailable");
    return this.#options.inbox.source(id);
  }
  jobs(limit = 50, offset = 0) {
    return this.#options.store.listJobs(limit, offset);
  }
  searchArticles(params: Record<string, string | undefined>) {
    const query = parseArticleQuery(params);
    const { rows, omitted } = collectSearchableArticles(this.#options.store);
    return searchArticles(rows, omitted, query);
  }
  job(id: string) {
    return this.#options.store.readJob(id);
  }
  artifact(id: string) {
    return this.#options.reader.read(id);
  }
  judgments(limit = 50, offset = 0) {
    return this.#options.store.listJudgments(limit, offset);
  }
  judgment(id: string) {
    return this.#options.store.readJudgment(id);
  }
  revisions(limit = 50, offset = 0) {
    return this.#options.store.listWikiRevisions(limit, offset);
  }
  revision(id: string) {
    return this.#options.store.readWikiRevision(id);
  }
  saveJudgment(input: OwnerJudgmentInput) {
    exactKeys(
      input,
      [
        "idempotency_key",
        "canonical_id",
        "version_id",
        "artifact_id",
        "question",
        "text",
        "decision",
        "reason",
      ],
      ["ai_proposal"],
    );
    if (input.artifact_id !== null) {
      const view = this.artifact(input.artifact_id);
      if (view.version_id !== input.version_id || view.canonical_id !== input.canonical_id)
        throw new Error("binding_mismatch");
    }
    return this.#options.store.saveJudgment(input);
  }
  saveWikiRevision(input: WikiRevisionInput) {
    // Store validates the complete shape before using references. Reader additionally verifies
    // registered artifact bytes/manifest/quotes, including missing or changed files.
    exactKeys(input, [
      "idempotency_key",
      "question",
      "text",
      "source_version_ids",
      "claim_references",
      "previous_revision_id",
      "change_reason",
      "dispute_scope",
    ]);
    if (!Array.isArray(input.claim_references) || input.claim_references.length > 100)
      throw new Error("invalid_input");
    for (const ref of input.claim_references) {
      if ("kind" in ref) {
        this.#options.store.validateSourceSpan(ref);
        continue;
      }
      exactKeys(ref, ["version_id", "artifact_id", "claim_index"]);
      const view = this.artifact(ref.artifact_id);
      if (
        view.version_id !== ref.version_id ||
        !Number.isSafeInteger(ref.claim_index) ||
        !view.claims[ref.claim_index]
      )
        throw new Error("binding_mismatch");
    }
    return this.#options.store.saveWikiRevision(input);
  }
  get backupControl(): FixedBackupControl | undefined {
    return this.#options.backupControl;
  }
  status() {
    return {
      ...(this.backupControl ? { backup: this.backupControl.status() } : {}),
      paused: this.#options.store.isPaused(),
      active: this.#current !== null,
      background_error: this.#lastError,
      ...(this.#options.machineControl ? { machine: this.#options.machineControl.status() } : {}),
    };
  }
  reconcileMachineBudget(input: unknown) {
    exactKeys(input, ["startup", "expected", "accounted", "evidence"], ["user"]);
    const value = input as {
      startup: string;
      expected: number;
      accounted: number;
      evidence: string;
      user?: string;
    };
    machineUser(value.user);
    if (this.#draining || !this.#options.machineControl?.reconcileBudget)
      throw new Error("control_busy");
    return this.#options.machineControl.reconcileBudget(
      value.startup,
      value.expected,
      value.accounted,
      value.evidence,
      value.user,
    );
  }
  requestMachineBudgetReconciliation(input: unknown) {
    exactKeys(input, [], ["user"]);
    const user = (input as { user?: string }).user;
    machineUser(user);
    if (this.#draining || !this.#options.machineControl?.requestBudgetReconciliation)
      throw new Error("control_busy");
    this.#options.machineControl.requestBudgetReconciliation(user);
    return this.status();
  }
  machineAdmission(input: unknown) {
    exactKeys(input, ["stopped"], ["user"]);
    const stopped = (input as { stopped: unknown }).stopped;
    const user = (input as { user?: string }).user;
    if (typeof stopped !== "boolean") throw new Error("invalid_input");
    machineUser(user);
    if (this.#draining || !this.#options.machineControl?.setClaimsStopped)
      throw new Error("control_busy");
    this.#options.machineControl.setClaimsStopped(stopped, user);
    return this.status();
  }
  abandonMachine(input: unknown) {
    exactKeys(input, ["state_id"]);
    const id = (input as { state_id: unknown }).state_id;
    if (
      typeof id !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
    )
      throw new Error("invalid_input");
    if (this.#draining || !this.#options.machineControl) throw new Error("control_busy");
    return this.#options.machineControl.abandon(id);
  }
  pause() {
    this.#options.store.setPaused(true);
    return this.status();
  }
  resume() {
    if (this.#draining) throw new Error("control_busy");
    // Persisted control inputs recover queued work after process restart. This does not reset
    // failed/outcome_unknown/conflict jobs, and never invents liveness evidence for old leases.
    for (const jobId of this.#options.store.pendingControlInputs()) {
      const input = this.#options.store.processingInput(jobId) as unknown as PipelineInput;
      if (
        this.#options.cloudMachineMode &&
        input.revision.startsWith("pa_") &&
        input.policy.sensitivity === "internal"
      )
        continue;
      if (input.policy.sensitivity !== "public" || input.policy.provider_policy !== "cloud_allowed")
        throw new Error("invalid_input");
      this.#enqueue({ input, batchId: this.#options.store.jobBudget(jobId) });
    }
    this.#options.store.setPaused(false);
    this.#kick();
    return this.status();
  }
  retry(id: string) {
    if (this.#draining) throw new Error("control_busy");
    if (this.#working) throw new Error("control_busy");
    const job = this.job(id);
    const input = this.#options.store.processingInput(id) as unknown as PipelineInput;
    if (input.policy.sensitivity !== "public" || input.policy.provider_policy !== "cloud_allowed")
      throw new Error("invalid_input");
    if (
      this.#options.store
        .jobs(job.version_id)
        .some(
          (prior) =>
            prior.processing_revision === job.processing_revision &&
            prior.stage_index < job.stage_index &&
            prior.state !== "succeeded",
        )
    )
      throw new Error("retry_not_allowed");
    const pipeline = this.#pipeline(input);
    const plan = pipeline.plan(input);
    // Reject changed prompt/skill/config before reopening the failed stage. The
    // exact existing registration is an atomic no-op; upgrades require a new revision.
    this.#options.store.registerProcessingBatch([plan]);
    const batchId = this.#options.store.jobBudget(id);
    this.#options.store.retry(id);
    this.#queue.unshift({ input, batchId, onlyJobId: job.job_id });
    this.#kick();
    return this.job(id);
  }
  #enqueue(work: Work) {
    const same = (candidate: Work) =>
      !candidate.onlyJobId &&
      candidate.input.version_id === work.input.version_id &&
      candidate.input.revision === work.input.revision;
    if ((this.#current && same(this.#current)) || this.#queue.some(same)) return;
    if (this.#queue.length >= 100) throw new Error("control_busy");
    this.#queue.push(work);
  }
  #kick() {
    if (this.#working) return;
    this.#working = Promise.resolve()
      .then(async () => {
        while (this.#queue.length && !this.#draining) {
          const work = this.#queue[0];
          if (!work || (!work.onlyJobId && this.#options.store.isPaused())) break;
          this.#queue.shift();
          this.#current = work;
          try {
            await this.#pipeline(work.input).run(work.input, {
              batchId: work.batchId,
              ...(work.onlyJobId ? { manual: true, onlyJobId: work.onlyJobId } : {}),
            });
          } catch {
            this.#lastError = "dependency_unavailable";
          } finally {
            this.#current = null;
          }
          if (!work.onlyJobId && this.#options.store.isPaused()) {
            this.#queue.unshift(work);
            break;
          }
        }
      })
      .finally(() => {
        this.#working = null;
      });
  }
  beginDrain(): void {
    this.#draining = true;
    this.#options.store.beginDrain();
  }
  /** Tests/shutdown can await the current drain; page closure never calls this or cancels it. */
  async idle(): Promise<void> {
    await this.#working;
  }
}
