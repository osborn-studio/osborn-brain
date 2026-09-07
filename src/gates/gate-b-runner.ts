import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";

import reminderFixture from "../../fixtures/today/p0-reminders.json" with { type: "json" };
import { captureText } from "../capture/capture-service.ts";
import { checksumCanonicalRegistry } from "../domain/canonical-events.ts";
import {
  type CanonicalId,
  deleteCanonicalObject,
  parseCanonicalId,
} from "../domain/canonical-identity.ts";
import {
  type EventId,
  exportEventJsonl,
  type LedgerEvent,
  parseEventId,
} from "../domain/event-ledger.ts";
import {
  buildCanonicalFixtureProjection,
  type CanonicalFixtureProjection,
  runP0SmokeSuite,
  type SmokeModeRun,
  type SmokeRunReport,
} from "../evaluation/smoke-runner.ts";
import { projectCardFeedback, recordCardFeedback } from "../feedback/card-feedback.ts";
import {
  type CanonicalFixtureNote,
  type FIXTURE_SCENARIOS,
  loadCanonicalFixtureCorpus,
  validateCanonicalFixtureCorpus,
} from "../fixtures/canonical-fixtures.ts";
import {
  collectDoctorReport,
  type DoctorReport,
  probeRuntimeEventLedger,
} from "../health/doctor-service.ts";
import { GbrainCliAdapter } from "../integrations/gbrain-adapter.ts";
import {
  type CanonicalContentSnapshot,
  type MaterializationManifest,
  materializeCanonicalMarkdown,
} from "../materialization/markdown-materializer.ts";
import { OsbornQueryService } from "../query/query-service.ts";
import { SQLiteCanonicalRegistryProjection } from "../storage/sqlite-canonical-registry.ts";
import { SQLiteEventLedger } from "../storage/sqlite-event-ledger.ts";
import { generateTodayCandidate } from "../today/today-candidate.ts";

export interface RunGateBOptions {
  readonly projectRoot: string;
  readonly runtimeDirectory: string;
  readonly upstreamPath: string;
  readonly contentCommit: string;
}

export interface GateBObservation {
  readonly runtime_started_empty: boolean;
  readonly content_commit: string;
  readonly capture: {
    readonly status: "captured" | "duplicate";
    readonly event_offset: number;
    readonly query_state: "supported" | "partial" | "abstained";
    readonly citation_count: number;
    readonly latency_ms: number;
  };
  readonly corpus: {
    readonly fixture_count: number;
    readonly scenario_counts: Readonly<Record<(typeof FIXTURE_SCENARIOS)[number], number>>;
    readonly initial_event_offset: number;
    readonly registry_checksum_match: boolean;
    readonly materialization_match: boolean;
    readonly rename_identity_stable: boolean;
  };
  readonly smoke: {
    readonly question_count: number;
    readonly mode_run_count: number;
    readonly passed: number;
    readonly failed: number;
    readonly routing_recall_at_k: number;
    readonly citation_file_support_rate: number;
    readonly citation_openable_rate: number;
    readonly first_query_ms: number;
    readonly remaining_median_ms: number;
    readonly total_duration_ms: number;
  };
  readonly local_queries: {
    readonly count: number;
    readonly citation_or_abstain_count: number;
    readonly citation_or_abstain_rate: number;
    readonly supported: number;
    readonly abstained: number;
  };
  readonly today_feedback: {
    readonly today_state: "candidate" | "empty";
    readonly card_id: string | null;
    readonly feedback_state: string;
    readonly feedback_event_count: number;
    readonly undo_event_count: number;
    readonly history_retained: boolean;
    readonly markdown_unchanged: boolean;
    readonly post_feedback_event_offset: number;
  };
  readonly recovery: {
    readonly exported_event_count: number;
    readonly recovered_event_offset: number;
    readonly registry_checksum_match: boolean;
    readonly feedback_state_match: boolean;
    readonly deleted_canonical_id: CanonicalId;
    readonly deleted_query_hits: number;
    readonly survivor_query_hits: number;
    readonly deleted_marker_in_markdown: boolean;
    readonly rebuilt_from_empty: boolean;
    readonly duration_ms: number;
  };
  readonly doctor: DoctorReport;
}

type CaptureSliceResult = GateBObservation["capture"];

const captureCanonicalId = parseCanonicalId("cnt_01J60000000000000000000000");
const captureMarker = "GATEBCAPTURE-7XQ9";
const selectedLocalQueryIds = new Set([
  "smk_pm_01",
  "smk_pm_02",
  "smk_pm_03",
  "smk_inv_01",
  "smk_inv_02",
  "smk_pd_01",
  "smk_pd_02",
  "smk_pd_03",
  "smk_vw_01",
  "smk_vw_02",
]);
const deletionPath = "04_verbatim-writing/vw-09-opening-b.md";
const deletionMarker = "ledger-small-lamp";
const survivorMarker = "archive-woke-quietly";

export async function runGateB(options: RunGateBOptions): Promise<GateBObservation> {
  validateOptions(options);
  const entries = await readdir(options.runtimeDirectory);
  if (entries.length !== 0) throw new Error("Gate B runtime must start empty.");

  const capture = await runCaptureSlice(options);
  const fixtureRuntime = path.join(options.runtimeDirectory, "fixture-slice");
  await mkdir(fixtureRuntime, { recursive: true, mode: 0o700 });
  const corpusRoot = path.join(options.projectRoot, "fixtures/canonical");
  const questionSetPath = path.join(options.projectRoot, "fixtures/smoke/p0-questions.yaml");
  const reference = await buildCanonicalFixtureProjection(
    corpusRoot,
    path.join(fixtureRuntime, "reference-markdown"),
  );
  const corpus = await loadCanonicalFixtureCorpus(corpusRoot);
  const corpusSummary = validateCanonicalFixtureCorpus(corpus, { expectedCount: 40 });

  const ledger = new SQLiteEventLedger({
    path: path.join(fixtureRuntime, "ledger.sqlite"),
    eventIdFactory: deterministicEventIdFactory(),
  });
  const lastCanonicalEvents = await appendFixtureLifecycle(ledger, corpus);
  const initialHead = await ledger.getHead();
  const registryProjection = new SQLiteCanonicalRegistryProjection({
    path: path.join(fixtureRuntime, "registry.sqlite"),
  });
  const initialCheckpoint = await registryProjection.rebuild(ledger);
  const registry = registryProjection.readRegistry();
  const markdownRoot = path.join(fixtureRuntime, "markdown");
  const manifest = await materializeCanonicalMarkdown({
    outputRoot: markdownRoot,
    rawSourceRoots: [corpusRoot],
    registry,
    contents: reference.contents,
    sourceEventOffset: initialCheckpoint.last_offset,
    sensitiveSourcesEnabled: false,
  });
  const registryChecksumMatch =
    initialCheckpoint.registry_checksum === reference.manifest.registry_checksum;
  const materializationMatch = manifestsHaveSameFiles(manifest, reference.manifest);
  const renameIdentityStable = verifyRenameIdentity(registry, corpus);

  const adapter = new GbrainCliAdapter({
    upstreamPath: options.upstreamPath,
    homePath: path.join(fixtureRuntime, "gbrain-home"),
    commandTimeoutMs: 120_000,
    queryTimeoutMs: 15_000,
  });
  const smokeStarted = performance.now();
  const smoke = await runP0SmokeSuite({
    adapter,
    corpusRoot,
    questionSetPath,
    markdownRoot,
    contentCommit: options.contentCommit,
    projectionBuiltAt: "2026-07-18T20:00:00.000Z",
    projection: { registry, contents: reference.contents, manifest },
  });
  const smokeDuration = roundDuration(performance.now() - smokeStarted);
  const citationOpenability = await evaluateCitationOpenability(smoke, markdownRoot);
  const localQueries = summarizeSelectedLocalQueries(smoke.runs);

  const today = buildToday(registry, initialHead.last_offset);
  const markdownBeforeFeedback = manifestFileFingerprint(manifest);
  const presented = await recordCardFeedback({
    ledger,
    subject: {
      cardId: today.card.card_id,
      canonicalId: today.card.canonical_id,
      sourceEventOffset: today.source_event_offset,
    },
    command: { type: "shown" },
    occurredAt: "2026-07-18T20:10:00.000Z",
    actor: { actor_type: "system", actor_id: "gate-b-today" },
    idempotencyKey: "gateb:today:shown",
    correlationId: "cor_gateb_today",
  });
  await recordCardFeedback({
    ledger,
    subject: {
      cardId: today.card.card_id,
      canonicalId: today.card.canonical_id,
      sourceEventOffset: today.source_event_offset,
    },
    command: { type: "opened" },
    occurredAt: "2026-07-18T20:11:00.000Z",
    actor: { actor_type: "user", actor_id: "gate-b-user" },
    idempotencyKey: "gateb:today:opened",
    correlationId: "cor_gateb_today",
  });
  const dismissed = await recordCardFeedback({
    ledger,
    subject: {
      cardId: today.card.card_id,
      canonicalId: today.card.canonical_id,
      sourceEventOffset: today.source_event_offset,
    },
    command: { type: "dismissed", reason: { code: "irrelevant", detail: null } },
    occurredAt: "2026-07-18T20:12:00.000Z",
    actor: { actor_type: "user", actor_id: "gate-b-user" },
    idempotencyKey: "gateb:today:dismissed",
    correlationId: "cor_gateb_today",
  });
  if (!dismissed.projection.active_undo_token) throw new Error("Missing Gate B undo token.");
  const undone = await recordCardFeedback({
    ledger,
    subject: {
      cardId: today.card.card_id,
      canonicalId: today.card.canonical_id,
      sourceEventOffset: today.source_event_offset,
    },
    command: {
      type: "undo",
      targetEventId: dismissed.event.event_id,
      undoToken: dismissed.projection.active_undo_token,
    },
    occurredAt: "2026-07-18T20:13:00.000Z",
    actor: { actor_type: "user", actor_id: "gate-b-user" },
    idempotencyKey: "gateb:today:undo",
    correlationId: "cor_gateb_today",
  });
  const postFeedbackCheckpoint = await registryProjection.rebuild(ledger);
  const postFeedbackRegistry = registryProjection.readRegistry();
  const postFeedbackManifest = await materializeCanonicalMarkdown({
    outputRoot: markdownRoot,
    rawSourceRoots: [corpusRoot],
    registry: postFeedbackRegistry,
    contents: reference.contents,
    sourceEventOffset: postFeedbackCheckpoint.last_offset,
    sensitiveSourcesEnabled: false,
  });
  await adapter.sync({
    markdownRoot,
    registry: postFeedbackRegistry,
    manifest: postFeedbackManifest,
  });
  const markdownUnchanged =
    markdownBeforeFeedback === manifestFileFingerprint(postFeedbackManifest);

  const recoveryStarted = performance.now();
  const deletionNote = corpus.find((note) => note.path === deletionPath);
  if (!deletionNote) throw new Error("Gate B deletion fixture is missing.");
  const deletedCanonicalId = parseCanonicalId(deletionNote.frontmatter.canonical_id);
  const deletionCause = lastCanonicalEvents.get(deletedCanonicalId) ?? null;
  await ledger.append({
    event_type: "canonical.deleted",
    aggregate_type: "canonical",
    aggregate_id: deletedCanonicalId,
    occurred_at: "2026-07-18T20:14:00.000Z",
    actor: { actor_type: "user", actor_id: "gate-b-recovery" },
    idempotency_key: `gateb:canonical:${deletedCanonicalId}:delete`,
    causation_event_id: deletionCause,
    correlation_id: "cor_gateb_recovery",
    payload: { canonical_id: deletedCanonicalId, reason: "gate_b_recovery_drill" },
  });
  const authoritativeEvents = await readAllEvents(ledger);
  const exported = exportEventJsonl(authoritativeEvents, {
    startOffset: 1,
    previousChecksum: null,
  });
  registryProjection.close();
  ledger.close();

  const recoveryRuntime = path.join(options.runtimeDirectory, "recovery-slice");
  await mkdir(recoveryRuntime, { recursive: true, mode: 0o700 });
  const recoveredLedger = new SQLiteEventLedger({
    path: path.join(recoveryRuntime, "ledger.sqlite"),
  });
  await recoveredLedger.importJsonl(exported.jsonl, { startOffset: 1, previousChecksum: null });
  const recoveredRegistryProjection = new SQLiteCanonicalRegistryProjection({
    path: path.join(recoveryRuntime, "registry.sqlite"),
  });
  const recoveredCheckpoint = await recoveredRegistryProjection.rebuild(recoveredLedger);
  const recoveredRegistry = recoveredRegistryProjection.readRegistry();
  const expectedDeletedRegistry = deleteCanonicalObject(postFeedbackRegistry, {
    canonicalId: deletedCanonicalId,
    occurredAt: "2026-07-18T20:14:00.000Z",
  });
  const recoveredMarkdownRoot = path.join(recoveryRuntime, "markdown");
  const recoveredManifest = await materializeCanonicalMarkdown({
    outputRoot: recoveredMarkdownRoot,
    rawSourceRoots: [corpusRoot],
    registry: recoveredRegistry,
    contents: reference.contents,
    sourceEventOffset: recoveredCheckpoint.last_offset,
    sensitiveSourcesEnabled: false,
  });
  const recoveryAdapter = new GbrainCliAdapter({
    upstreamPath: options.upstreamPath,
    homePath: path.join(recoveryRuntime, "gbrain-home"),
    commandTimeoutMs: 120_000,
    queryTimeoutMs: 15_000,
  });
  const recoveredSync = await recoveryAdapter.sync({
    markdownRoot: recoveredMarkdownRoot,
    registry: recoveredRegistry,
    manifest: recoveredManifest,
  });
  if (recoveredSync.state !== "ok") throw new Error("Gate B recovery sync failed.");
  const deletedQuery = await recoveryAdapter.query({
    query: deletionMarker,
    limit: 5,
    requiredEventOffset: recoveredCheckpoint.last_offset,
    registry: recoveredRegistry,
  });
  const survivorQuery = await recoveryAdapter.query({
    query: survivorMarker,
    limit: 5,
    requiredEventOffset: recoveredCheckpoint.last_offset,
    registry: recoveredRegistry,
  });
  const deletedMarkerInMarkdown = await markdownTreeContains(recoveredMarkdownRoot, deletionMarker);
  const recoveredEvents = await readAllEvents(recoveredLedger);
  const recoveredFeedback = projectCardFeedback(
    {
      cardId: today.card.card_id,
      canonicalId: today.card.canonical_id,
      sourceEventOffset: today.source_event_offset,
    },
    recoveredEvents,
  );
  const engineDoctor = await recoveryAdapter.doctor();
  const eventLedgerProbe = await probeRuntimeEventLedger(recoveryRuntime);
  const doctor = collectDoctorReport({
    contentCommit: options.contentCommit,
    eventLedger: eventLedgerProbe,
    engineDoctor,
    checkedAt: "2026-07-18T20:20:00.000Z",
  });
  recoveredRegistryProjection.close();
  recoveredLedger.close();

  return {
    runtime_started_empty: true,
    content_commit: options.contentCommit,
    capture,
    corpus: {
      fixture_count: corpusSummary.count,
      scenario_counts: corpusSummary.scenario_counts,
      initial_event_offset: initialHead.last_offset,
      registry_checksum_match: registryChecksumMatch,
      materialization_match: materializationMatch,
      rename_identity_stable: renameIdentityStable,
    },
    smoke: summarizeSmoke(smoke, citationOpenability, smokeDuration),
    local_queries: localQueries,
    today_feedback: {
      today_state: today.state,
      card_id: today.card.card_id,
      feedback_state: undone.projection.state,
      feedback_event_count: undone.projection.event_count,
      undo_event_count: undone.projection.undone_event_ids.length,
      history_retained:
        presented.event.offset < dismissed.event.offset &&
        authoritativeEvents.some((event) => event.event_id === dismissed.event.event_id),
      markdown_unchanged: markdownUnchanged,
      post_feedback_event_offset: postFeedbackCheckpoint.last_offset,
    },
    recovery: {
      exported_event_count: exported.manifest.event_count,
      recovered_event_offset: recoveredCheckpoint.last_offset,
      registry_checksum_match:
        checksumCanonicalRegistry(recoveredRegistry) ===
        checksumCanonicalRegistry(expectedDeletedRegistry),
      feedback_state_match: recoveredFeedback.state === undone.projection.state,
      deleted_canonical_id: deletedCanonicalId,
      deleted_query_hits: deletedQuery.state === "ok" ? deletedQuery.hits.length : -1,
      survivor_query_hits: survivorQuery.state === "ok" ? survivorQuery.hits.length : 0,
      deleted_marker_in_markdown: deletedMarkerInMarkdown,
      rebuilt_from_empty: true,
      duration_ms: roundDuration(performance.now() - recoveryStarted),
    },
    doctor,
  };
}

async function runCaptureSlice(options: RunGateBOptions): Promise<CaptureSliceResult> {
  const runtime = path.join(options.runtimeDirectory, "capture-slice");
  const startedAt = performance.now();
  const captured = await captureText({
    runtimeDirectory: runtime,
    text: `${captureMarker} records one deterministic end-to-end source.`,
    title: "Gate B capture fixture",
    idempotencyKey: "gateb:capture:fixture",
    now: () => "2026-07-18T19:00:00.000Z",
    canonicalIdFactory: () => captureCanonicalId,
  });
  const ledger = new SQLiteEventLedger({ path: path.join(runtime, "ledger.sqlite") });
  const events = await readAllEvents(ledger);
  const captureEvent = events.find((event) => event.event_type === "capture.received");
  if (!captureEvent) throw new Error("Gate B capture event is missing.");
  const registryProjection = new SQLiteCanonicalRegistryProjection({
    path: path.join(runtime, "registry.sqlite"),
  });
  const registry = registryProjection.readRegistry();
  const content = capturedContent(captureEvent);
  const markdownRoot = path.join(runtime, "markdown");
  const manifest = await materializeCanonicalMarkdown({
    outputRoot: markdownRoot,
    rawSourceRoots: [],
    registry,
    contents: [content],
    sourceEventOffset: captured.source_event_offset,
    sensitiveSourcesEnabled: false,
  });
  const adapter = new GbrainCliAdapter({
    upstreamPath: options.upstreamPath,
    homePath: path.join(runtime, "gbrain-home"),
    commandTimeoutMs: 120_000,
    queryTimeoutMs: 15_000,
  });
  const sync = await adapter.sync({ markdownRoot, registry, manifest });
  if (sync.state !== "ok") throw new Error("Gate B capture projection sync failed.");
  const response = await new OsbornQueryService({ adapter }).query({
    question: captureMarker,
    registry,
    contents: [content],
    authorizedCanonicalIds: [captureCanonicalId],
    snapshot: {
      contentCommit: options.contentCommit,
      eventOffset: captured.source_event_offset,
      projectionBuiltAt: "2026-07-18T19:05:00.000Z",
    },
    traceId: "trc_gateb_capture",
  });
  registryProjection.close();
  ledger.close();
  if (!response.answer.includes(captureMarker)) {
    throw new Error("Gate B capture query did not return its marker.");
  }
  return {
    status: captured.status,
    event_offset: captured.source_event_offset,
    query_state: response.answer_state,
    citation_count: response.citations.length,
    latency_ms: roundDuration(performance.now() - startedAt),
  };
}

async function appendFixtureLifecycle(
  ledger: SQLiteEventLedger,
  corpus: readonly CanonicalFixtureNote[],
): Promise<ReadonlyMap<CanonicalId, EventId>> {
  const lastEvents = new Map<CanonicalId, EventId>();
  for (const note of corpus) {
    const canonicalId = parseCanonicalId(note.frontmatter.canonical_id);
    const currentSlug = note.path.slice(0, -3);
    const priorPath = note.frontmatter.fixture.previous_path;
    const priorSlug = note.frontmatter.fixture.previous_slug;
    const correlationId = `cor_gateb_${canonicalId.slice(4)}`;
    const created = await ledger.append({
      event_type: "canonical.created",
      aggregate_type: "canonical",
      aggregate_id: canonicalId,
      occurred_at: note.frontmatter.created,
      actor: { actor_type: "system", actor_id: "gate-b-fixture-loader" },
      idempotency_key: `gateb:canonical:${canonicalId}:created`,
      causation_event_id: null,
      correlation_id: correlationId,
      payload: {
        canonical_id: canonicalId,
        object_type: note.frontmatter.type,
        path: priorPath ?? note.path,
        slug: priorSlug ?? currentSlug,
      },
    });
    let last = created.event;
    if (priorPath && priorSlug) {
      const moved = await ledger.append({
        event_type: "canonical.moved",
        aggregate_type: "canonical",
        aggregate_id: canonicalId,
        occurred_at: note.frontmatter.updated,
        actor: { actor_type: "system", actor_id: "gate-b-fixture-loader" },
        idempotency_key: `gateb:canonical:${canonicalId}:moved`,
        causation_event_id: last.event_id,
        correlation_id: correlationId,
        payload: { canonical_id: canonicalId, old_path: priorPath, new_path: note.path },
      });
      last = moved.event;
      const renamed = await ledger.append({
        event_type: "canonical.renamed",
        aggregate_type: "canonical",
        aggregate_id: canonicalId,
        occurred_at: note.frontmatter.updated,
        actor: { actor_type: "system", actor_id: "gate-b-fixture-loader" },
        idempotency_key: `gateb:canonical:${canonicalId}:renamed`,
        causation_event_id: last.event_id,
        correlation_id: correlationId,
        payload: { canonical_id: canonicalId, old_slug: priorSlug, new_slug: currentSlug },
      });
      last = renamed.event;
    }
    lastEvents.set(canonicalId, last.event_id);
  }
  return lastEvents;
}

function buildToday(registry: CanonicalFixtureProjection["registry"], sourceEventOffset: number) {
  const fixture = reminderFixture.reminders[0];
  if (fixture?.sensitivity !== "internal") {
    throw new Error("Gate B Today fixture is invalid.");
  }
  const canonicalId = parseCanonicalId(fixture.canonical_id);
  const result = generateTodayCandidate({
    now: "2026-07-18T20:00:00.000Z",
    sourceEventOffset,
    registry,
    authorizedCanonicalIds: [canonicalId],
    reminders: [
      {
        canonicalId,
        title: fixture.title,
        path: fixture.path,
        remindAt: fixture.remind_at,
        sensitivity: "internal",
        provenance: fixture.provenance.map((source) => ({
          sourceEventId: source.source_event_id,
          sourceUrl: source.source_url,
          capturedAt: source.captured_at,
        })),
      },
    ],
  });
  if (result.state !== "candidate") throw new Error("Gate B Today candidate is missing.");
  return result;
}

function capturedContent(event: LedgerEvent): CanonicalContentSnapshot {
  const title = requirePayloadString(event, "title");
  const body = requirePayloadString(event, "body");
  return {
    canonicalId: parseCanonicalId(requirePayloadString(event, "canonical_id")),
    objectType: "source",
    title,
    maturity: "seed",
    reviewState: "not_reviewed",
    confidence: "low",
    sensitivity: "internal",
    providerPolicy: "local_only",
    createdAt: event.occurred_at,
    provenance: [
      {
        sourceEventId: event.event_id,
        channel: "manual",
        sourceUrl: `capture://cli/${event.event_id}`,
        capturedAt: event.occurred_at,
      },
    ],
    related: [],
    body: `# ${title}\n\n${body}`,
  };
}

function requirePayloadString(event: LedgerEvent, key: string): string {
  const value = event.payload[key];
  if (typeof value !== "string" || value.length < 1) {
    throw new Error("Gate B capture payload is invalid.");
  }
  return value;
}

function verifyRenameIdentity(
  registry: CanonicalFixtureProjection["registry"],
  corpus: readonly CanonicalFixtureNote[],
): boolean {
  const renamed = corpus.filter((note) => note.frontmatter.fixture.previous_path !== undefined);
  return (
    renamed.length > 0 &&
    renamed.every((note) => {
      const canonicalId = note.frontmatter.canonical_id;
      return (
        registry.objects.some(
          (object) => object.canonicalId === canonicalId && object.currentPath === note.path,
        ) &&
        registry.aliases.some(
          (alias) =>
            alias.aliasType === "path" &&
            alias.aliasValue === note.frontmatter.fixture.previous_path &&
            alias.canonicalId === canonicalId,
        ) &&
        registry.aliases.some(
          (alias) =>
            alias.aliasType === "slug" &&
            alias.aliasValue === note.frontmatter.fixture.previous_slug &&
            alias.canonicalId === canonicalId,
        )
      );
    })
  );
}

async function evaluateCitationOpenability(
  report: SmokeRunReport,
  markdownRoot: string,
): Promise<{ readonly expected: number; readonly openable: number }> {
  const citations = report.runs.flatMap((run) => run.citations);
  let openable = 0;
  for (const citation of citations) {
    const match = /^L([1-9][0-9]*)-L([1-9][0-9]*)$/.exec(citation.anchor);
    if (!match) continue;
    const start = Number(match[1]);
    const end = Number(match[2]);
    const file = Bun.file(path.join(markdownRoot, citation.path));
    if (!(await file.exists())) continue;
    const lineCount = (await file.text()).split("\n").length;
    if (start <= end && end <= lineCount) openable++;
  }
  return { expected: citations.length, openable };
}

function summarizeSelectedLocalQueries(runs: readonly SmokeModeRun[]) {
  const selected = runs.filter(
    (run) => run.mode === "full" && selectedLocalQueryIds.has(run.question_id),
  );
  const citationOrAbstain = selected.filter(
    (run) => run.passed && (run.citations.length > 0 || run.answer_state === "abstained"),
  );
  return {
    count: selected.length,
    citation_or_abstain_count: citationOrAbstain.length,
    citation_or_abstain_rate: ratio(citationOrAbstain.length, selected.length),
    supported: selected.filter((run) => run.answer_state === "supported").length,
    abstained: selected.filter((run) => run.answer_state === "abstained").length,
  };
}

function summarizeSmoke(
  report: SmokeRunReport,
  openability: { readonly expected: number; readonly openable: number },
  totalDurationMs: number,
) {
  const remaining = report.runs
    .slice(1)
    .map((run) => run.latency_ms)
    .sort((left, right) => left - right);
  return {
    question_count: report.summary.question_count,
    mode_run_count: report.summary.mode_run_count,
    passed: report.summary.passed,
    failed: report.summary.failed,
    routing_recall_at_k: report.summary.routing_recall_at_k,
    citation_file_support_rate: report.summary.citation_file_support_rate,
    citation_openable_rate: ratio(openability.openable, openability.expected),
    first_query_ms: report.runs[0]?.latency_ms ?? 0,
    remaining_median_ms: percentile(remaining, 0.5),
    total_duration_ms: totalDurationMs,
  };
}

function manifestsHaveSameFiles(
  left: MaterializationManifest,
  right: MaterializationManifest,
): boolean {
  return manifestFileFingerprint(left) === manifestFileFingerprint(right);
}

function manifestFileFingerprint(manifest: MaterializationManifest): string {
  return JSON.stringify(
    [...manifest.files]
      .map((file) => ({
        canonical_id: file.canonical_id,
        kind: file.kind,
        path: file.path,
        checksum: file.checksum,
      }))
      .sort((left, right) => left.path.localeCompare(right.path)),
  );
}

async function markdownTreeContains(root: string, marker: string): Promise<boolean> {
  for await (const relative of new Bun.Glob("**/*.md").scan({ cwd: root, onlyFiles: true })) {
    if ((await Bun.file(path.join(root, relative)).text()).includes(marker)) return true;
  }
  return false;
}

async function readAllEvents(ledger: SQLiteEventLedger): Promise<LedgerEvent[]> {
  const head = await ledger.getHead();
  const events: LedgerEvent[] = [];
  let afterOffset = 0;
  while (afterOffset < head.last_offset) {
    const batch = await ledger.readAfter(afterOffset, Math.min(10_000, head.last_offset));
    if (batch.length === 0) throw new Error("Gate B ledger ended before its head.");
    events.push(...batch);
    afterOffset = batch.at(-1)?.offset ?? afterOffset;
  }
  return events;
}

function deterministicEventIdFactory(): () => EventId {
  let index = 0;
  return () => {
    if (index > 99) throw new Error("Gate B deterministic event ID range exhausted.");
    const suffix = String(index++).padStart(2, "0");
    return parseEventId(`evt_01J500000000000000000000${suffix}`);
  };
}

function validateOptions(options: RunGateBOptions): void {
  if (
    !path.isAbsolute(options.projectRoot) ||
    !path.isAbsolute(options.runtimeDirectory) ||
    !path.isAbsolute(options.upstreamPath) ||
    path.parse(options.runtimeDirectory).root === options.runtimeDirectory ||
    !/^[0-9a-f]{40}$/.test(options.contentCommit)
  ) {
    throw new Error("Gate B options are invalid.");
  }
}

function percentile(sorted: readonly number[], quantile: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * quantile) - 1);
  return sorted[index] ?? 0;
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 1 : Math.round((numerator / denominator) * 10_000) / 10_000;
}

function roundDuration(value: number): number {
  return Math.round(value * 100) / 100;
}
