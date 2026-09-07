#!/usr/bin/env bun

import { mkdir } from "node:fs/promises";
import path from "node:path";

import {
  type CaptureTextOptions,
  CaptureValidationError,
  captureText,
} from "../capture/capture-service.ts";
import { type CanonicalId, parseCanonicalId } from "../domain/canonical-identity.ts";
import {
  collectDoctorReport,
  DoctorValidationError,
  probeGitContentCommit,
  probeRuntimeEventLedger,
  renderDoctorHuman,
  renderDoctorJson,
} from "../health/doctor-service.ts";
import { GbrainCliAdapter } from "../integrations/gbrain-adapter.ts";
import { resolveFrozenGbrainUpstreamPath } from "../integrations/gbrain-upstream.ts";
import { PaTelegramBridge, PaTelegramBridgeError } from "../integrations/pa-telegram.ts";
import type { Sensitivity } from "../security/provider-policy.ts";
import { SQLiteEventLedger } from "../storage/sqlite-event-ledger.ts";
import {
  SQLiteTemporalProjection,
  TemporalProjectionError,
  type TemporalQueryResult,
} from "../temporal/temporal-projection.ts";
import { generateTodayBrief, TodayBriefValidationError } from "../today/today-brief.ts";
import {
  type BrainTodayTelegramTransport,
  TodayDeliveryError,
  type TodayDeliveryMode,
  TodayDeliveryService,
  type TodayOperationalMetrics,
} from "../today/today-delivery.ts";
import { refreshTodayRuntimeInput, TodayInputRefreshError } from "../today/today-input-refresh.ts";
import { loadTodayRuntimeInput, TodayRuntimeInputError } from "../today/today-runtime-input.ts";
import {
  createTodayStateBackup,
  restoreTodayStateBackup,
  TodayStateBackupError,
  verifyTodayStateBackup,
} from "../today/today-state-backup.ts";

interface CaptureArguments {
  readonly text: string | null;
  readonly title?: string;
  readonly sensitivity: Sensitivity;
  readonly runtimeDirectory: string;
  readonly idempotencyKey?: string;
  readonly json: boolean;
}

interface DoctorArguments {
  readonly runtimeDirectory: string;
  readonly gbrainHome: string;
  readonly gbrainUpstream: string;
  readonly json: boolean;
}

interface TimelineArguments {
  readonly runtimeDirectory: string;
  readonly canonicalId: CanonicalId;
  readonly predicate: string;
  readonly asOf: string;
  readonly rebuild: boolean;
  readonly json: boolean;
}

interface TodayArgumentsBase {
  readonly runtimeDirectory: string;
  readonly paBaseUrl: string;
  readonly json: boolean;
}

interface TodayDeliverArguments extends TodayArgumentsBase {
  readonly command: "deliver";
  readonly inputPath: string;
  readonly mode: TodayDeliveryMode;
}

interface TodayReceiptArguments extends TodayArgumentsBase {
  readonly command: "receipts";
}

interface TodayRefreshArguments extends TodayArgumentsBase {
  readonly command: "refresh";
  readonly inputPath: string;
}

interface TodayOperationsArguments extends TodayArgumentsBase, TodayOperationalMetrics {
  readonly command: "operations";
}

interface TodayBackupArguments extends TodayArgumentsBase {
  readonly command: "backup";
  readonly backupRoot: string;
  readonly retainCount: number;
}

interface TodayVerifyBackupArguments extends TodayArgumentsBase {
  readonly command: "verify-backup";
  readonly manifestPath: string;
}

interface TodayRestoreArguments extends TodayArgumentsBase {
  readonly command: "restore";
  readonly manifestPath: string;
  readonly targetRuntimeDirectory: string;
}

type TodayArguments =
  | TodayDeliverArguments
  | TodayReceiptArguments
  | TodayRefreshArguments
  | TodayOperationsArguments
  | TodayBackupArguments
  | TodayVerifyBackupArguments
  | TodayRestoreArguments;

async function main(argv: readonly string[]): Promise<number> {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    console.log(helpText());
    return argv.length === 0 ? 2 : 0;
  }
  if (argv[0] === "doctor") {
    return runDoctor(parseDoctorArguments(argv.slice(1)));
  }
  if (argv[0] === "timeline") {
    return runTimeline(parseTimelineArguments(argv.slice(1)));
  }
  if (argv[0] === "today") {
    return runToday(parseTodayArguments(argv.slice(1)));
  }
  if (argv[0] !== "capture") {
    throw new CaptureValidationError("invalid_capture_event", "Unknown brain command.");
  }
  const args = parseCaptureArguments(argv.slice(1));
  const text = args.text ?? (await Bun.stdin.text());
  const options: CaptureTextOptions = {
    runtimeDirectory: args.runtimeDirectory,
    text,
    sensitivity: args.sensitivity,
    ...(args.title === undefined ? {} : { title: args.title }),
    ...(args.idempotencyKey === undefined ? {} : { idempotencyKey: args.idempotencyKey }),
  };
  const result = await captureText(options);
  if (args.json) {
    console.log(JSON.stringify(result));
  } else {
    console.log(`${result.status}: ${result.canonical_id} -> ${result.path}`);
  }
  return 0;
}

async function runToday(args: TodayArguments): Promise<number> {
  if (args.command === "refresh") {
    printTodayResult(
      await refreshTodayRuntimeInput({
        runtimeDirectory: args.runtimeDirectory,
        inputPath: args.inputPath,
      }),
      args.json,
    );
    return 0;
  }
  if (args.command === "backup") {
    printTodayResult(
      await createTodayStateBackup({
        runtimeDirectory: args.runtimeDirectory,
        backupRoot: args.backupRoot,
        retainCount: args.retainCount,
      }),
      args.json,
    );
    return 0;
  }
  if (args.command === "verify-backup") {
    printTodayResult(await verifyTodayStateBackup(args.manifestPath), args.json);
    return 0;
  }
  if (args.command === "restore") {
    printTodayResult(
      await restoreTodayStateBackup({
        manifestPath: args.manifestPath,
        targetRuntimeDirectory: args.targetRuntimeDirectory,
      }),
      args.json,
    );
    return 0;
  }
  if (args.command === "operations") {
    const service = new TodayDeliveryService({
      runtimeDirectory: args.runtimeDirectory,
      transport: dryRunTransport,
    });
    printTodayResult(
      await service.recordOperations({
        maintenanceMinutes: args.maintenanceMinutes,
        queue: args.queue,
      }),
      args.json,
    );
    return 0;
  }
  if (args.command === "deliver") {
    const loaded = await loadTodayRuntimeInput(args.inputPath, new Date().toISOString());
    if (!loaded) {
      printTodayResult({ state: "no_input", delivered: 0, skipped: 0, previews: [] }, args.json);
      return 0;
    }
    const transport = args.mode === "live" ? createPaBridge(args.paBaseUrl) : dryRunTransport;
    const service = new TodayDeliveryService({
      runtimeDirectory: args.runtimeDirectory,
      transport,
    });
    const result = await service.deliver({
      brief: generateTodayBrief(loaded, {
        excludedCardIds: await service.deliveredCardIds(),
      }),
      mode: args.mode,
    });
    printTodayResult(result, args.json);
    return 0;
  }

  const bridge = createPaBridge(args.paBaseUrl);
  const service = new TodayDeliveryService({
    runtimeDirectory: args.runtimeDirectory,
    transport: bridge,
  });
  const result = await service.applyReceipts(await bridge.pullReceipts());
  printTodayResult(result, args.json);
  return 0;
}

const dryRunTransport: BrainTodayTelegramTransport = {
  async deliver() {
    throw new TodayDeliveryError(
      "delivery_failed",
      "Dry-run transport must never perform a network delivery.",
    );
  },
};

function createPaBridge(baseUrl: string): PaTelegramBridge {
  return new PaTelegramBridge({
    baseUrl,
    bearerToken: Bun.env.CRON_SECRET ?? "",
  });
}

function printTodayResult(value: unknown, json: boolean): void {
  console.log(json ? JSON.stringify(value) : `OSBORN Brain Today: ${JSON.stringify(value)}`);
}

async function runDoctor(args: DoctorArguments): Promise<number> {
  const projectRoot = path.resolve(import.meta.dir, "../..");
  const adapter = new GbrainCliAdapter({
    upstreamPath: args.gbrainUpstream,
    homePath: args.gbrainHome,
    commandTimeoutMs: 120_000,
  });
  const [contentCommit, eventLedger, engineDoctor] = await Promise.all([
    probeGitContentCommit(projectRoot),
    probeRuntimeEventLedger(args.runtimeDirectory),
    adapter.doctor(),
  ]);
  const report = collectDoctorReport({
    contentCommit,
    eventLedger,
    engineDoctor,
    checkedAt: new Date().toISOString(),
  });
  console.log(args.json ? renderDoctorJson(report) : renderDoctorHuman(report));
  return report.status === "green" ? 0 : 1;
}

async function runTimeline(args: TimelineArguments): Promise<number> {
  await mkdir(args.runtimeDirectory, { recursive: true });
  const ledger = new SQLiteEventLedger({
    path: path.join(args.runtimeDirectory, "ledger.sqlite"),
  });
  try {
    const projection = new SQLiteTemporalProjection({
      path: path.join(args.runtimeDirectory, "timeline.sqlite"),
    });
    try {
      if (args.rebuild) await projection.rebuild(ledger);
      const head = await ledger.getHead();
      const result = projection.queryAsOf({
        subjectCanonicalId: args.canonicalId,
        predicate: args.predicate,
        asOf: args.asOf,
        requiredEventOffset: head.last_offset,
      });
      console.log(args.json ? JSON.stringify(result) : renderTimelineHuman(result));
      return result.state === "stale" ? 1 : 0;
    } finally {
      projection.close();
    }
  } finally {
    ledger.close();
  }
}

function parseCaptureArguments(argv: readonly string[]): CaptureArguments {
  let text: string | null = null;
  let title: string | undefined;
  let sensitivity: Sensitivity = "internal";
  let runtimeDirectory = path.resolve("runtime");
  let idempotencyKey: string | undefined;
  let json = false;

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--json") {
      json = true;
      continue;
    }
    const value = argv[index + 1];
    if (!argument?.startsWith("--") || value === undefined) {
      throw new CaptureValidationError(
        "invalid_capture_event",
        "Capture arguments are invalid; use brain capture --help.",
      );
    }
    if (argument === "--text") text = value;
    else if (argument === "--title") title = value;
    else if (argument === "--runtime-dir") runtimeDirectory = value;
    else if (argument === "--idempotency-key") idempotencyKey = value;
    else if (argument === "--sensitivity") sensitivity = parseSensitivity(value);
    else {
      throw new CaptureValidationError(
        "invalid_capture_event",
        "Capture arguments contain an unknown option.",
      );
    }
    index++;
  }

  return {
    text,
    sensitivity,
    runtimeDirectory,
    json,
    ...(title === undefined ? {} : { title }),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  };
}

function parseDoctorArguments(argv: readonly string[]): DoctorArguments {
  let runtimeDirectory = path.resolve("runtime");
  let gbrainHome: string | null = null;
  let gbrainUpstream = resolveFrozenGbrainUpstreamPath({
    projectRoot: path.resolve(import.meta.dir, "../.."),
    ...(Bun.env.OSBORN_GBRAIN_UPSTREAM === undefined
      ? {}
      : { override: Bun.env.OSBORN_GBRAIN_UPSTREAM }),
  });
  let json = false;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--json") {
      json = true;
      continue;
    }
    const value = argv[index + 1];
    if (!argument?.startsWith("--") || value === undefined) {
      throw new DoctorValidationError(
        "invalid_runtime_path",
        "Doctor arguments are invalid; use brain doctor --help.",
      );
    }
    if (argument === "--runtime-dir") runtimeDirectory = value;
    else if (argument === "--gbrain-home") gbrainHome = value;
    else if (argument === "--gbrain-upstream") {
      gbrainUpstream = resolveFrozenGbrainUpstreamPath({
        projectRoot: path.resolve(import.meta.dir, "../.."),
        override: value,
      });
    } else {
      throw new DoctorValidationError(
        "invalid_runtime_path",
        "Doctor arguments contain an unknown option.",
      );
    }
    index++;
  }
  return {
    runtimeDirectory,
    gbrainHome: gbrainHome ?? path.join(runtimeDirectory, "gbrain-home"),
    gbrainUpstream,
    json,
  };
}

function parseTimelineArguments(argv: readonly string[]): TimelineArguments {
  let runtimeDirectory = path.resolve("runtime");
  let canonicalId: string | null = null;
  let predicate: string | null = null;
  let asOf: string | null = null;
  let rebuild = false;
  let json = false;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--json") {
      json = true;
      continue;
    }
    if (argument === "--rebuild") {
      rebuild = true;
      continue;
    }
    const value = argv[index + 1];
    if (!argument?.startsWith("--") || value === undefined) {
      throw new TemporalProjectionError(
        "invalid_query",
        "Timeline arguments are invalid; use brain timeline --help.",
      );
    }
    if (argument === "--runtime-dir") runtimeDirectory = value;
    else if (argument === "--canonical-id") canonicalId = value;
    else if (argument === "--predicate") predicate = value;
    else if (argument === "--as-of") asOf = value;
    else {
      throw new TemporalProjectionError(
        "invalid_query",
        "Timeline arguments contain an unknown option.",
      );
    }
    index++;
  }
  if (
    !path.isAbsolute(runtimeDirectory) ||
    canonicalId === null ||
    predicate === null ||
    asOf === null
  ) {
    throw new TemporalProjectionError(
      "invalid_query",
      "Timeline requires an absolute runtime, canonical ID, predicate, and as-of timestamp.",
    );
  }
  let parsedCanonicalId: CanonicalId;
  try {
    parsedCanonicalId = parseCanonicalId(canonicalId);
  } catch {
    throw new TemporalProjectionError("invalid_query", "Timeline canonical ID is invalid.");
  }
  return { runtimeDirectory, canonicalId: parsedCanonicalId, predicate, asOf, rebuild, json };
}

function parseTodayArguments(argv: readonly string[]): TodayArguments {
  const command = argv[0];
  if (
    command !== "deliver" &&
    command !== "receipts" &&
    command !== "refresh" &&
    command !== "operations" &&
    command !== "backup" &&
    command !== "verify-backup" &&
    command !== "restore"
  ) {
    throw new TodayRuntimeInputError("invalid_input", "Today subcommand is invalid.");
  }
  let runtimeDirectory = path.resolve("runtime");
  let inputPath: string | null = null;
  let paBaseUrl = Bun.env.OSBORN_PA_BASE_URL ?? "https://humaner.me";
  let mode: TodayDeliveryMode = "dry_run";
  let explicitMode = false;
  let backupRoot = "/Users/osborn/.osborn/backups/brain-today";
  let retainCount = 30;
  let manifestPath: string | null = null;
  let targetRuntimeDirectory: string | null = null;
  let maintenanceMinutes: number | null = null;
  let queueOpening: number | null = null;
  let queueArrivals: number | null = null;
  let queueHandled: number | null = null;
  let queueClosing: number | null = null;
  let json = false;

  for (let index = 1; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--json") {
      json = true;
      continue;
    }
    if (argument === "--live" || argument === "--dry-run") {
      if (explicitMode || command !== "deliver") {
        throw new TodayRuntimeInputError(
          "invalid_input",
          "Today delivery mode arguments are invalid.",
        );
      }
      mode = argument === "--live" ? "live" : "dry_run";
      explicitMode = true;
      continue;
    }
    const value = argv[index + 1];
    if (!argument?.startsWith("--") || value === undefined) {
      throw new TodayRuntimeInputError(
        "invalid_input",
        "Today arguments are invalid; use brain today --help.",
      );
    }
    if (argument === "--runtime-dir") runtimeDirectory = value;
    else if (argument === "--pa-base-url" && (command === "deliver" || command === "receipts"))
      paBaseUrl = value;
    else if (argument === "--input" && (command === "deliver" || command === "refresh"))
      inputPath = value;
    else if (argument === "--backup-root" && command === "backup") backupRoot = value;
    else if (argument === "--retain" && command === "backup")
      retainCount = parseTodayRetentionCount(value);
    else if (argument === "--manifest" && (command === "verify-backup" || command === "restore"))
      manifestPath = value;
    else if (argument === "--target-runtime" && command === "restore")
      targetRuntimeDirectory = value;
    else if (argument === "--maintenance-minutes" && command === "operations")
      maintenanceMinutes = parseTodayInteger(value);
    else if (argument === "--queue-opening" && command === "operations")
      queueOpening = parseTodayInteger(value);
    else if (argument === "--queue-arrivals" && command === "operations")
      queueArrivals = parseTodayInteger(value);
    else if (argument === "--queue-handled" && command === "operations")
      queueHandled = parseTodayInteger(value);
    else if (argument === "--queue-closing" && command === "operations")
      queueClosing = parseTodayInteger(value);
    else {
      throw new TodayRuntimeInputError("invalid_input", "Today contains an unknown option.");
    }
    index++;
  }
  if (
    !path.isAbsolute(runtimeDirectory) ||
    path.parse(runtimeDirectory).root === runtimeDirectory
  ) {
    throw new TodayRuntimeInputError(
      "invalid_input_path",
      "Today runtime directory must be absolute and non-root.",
    );
  }
  const base = { runtimeDirectory: path.normalize(runtimeDirectory), paBaseUrl, json };
  if (command === "receipts") return { command, ...base };
  if (command === "refresh") {
    return {
      command,
      ...base,
      inputPath: inputPath ?? path.join(base.runtimeDirectory, "today-input.json"),
    };
  }
  if (command === "operations") {
    if (
      maintenanceMinutes === null ||
      queueOpening === null ||
      queueArrivals === null ||
      queueHandled === null ||
      queueClosing === null
    ) {
      throw new TodayRuntimeInputError(
        "invalid_input",
        "Today operations require maintenance and all four queue counters.",
      );
    }
    return {
      command,
      ...base,
      maintenanceMinutes,
      queue: {
        opening: queueOpening,
        arrivals: queueArrivals,
        handled: queueHandled,
        closing: queueClosing,
      },
    };
  }
  if (command === "backup") return { command, ...base, backupRoot, retainCount };
  if (command === "verify-backup") {
    if (!manifestPath) {
      throw new TodayRuntimeInputError("invalid_input", "Backup verification requires --manifest.");
    }
    return { command, ...base, manifestPath };
  }
  if (command === "restore") {
    if (!manifestPath || !targetRuntimeDirectory) {
      throw new TodayRuntimeInputError(
        "invalid_input",
        "Backup recovery requires --manifest and --target-runtime.",
      );
    }
    return { command, ...base, manifestPath, targetRuntimeDirectory };
  }
  return {
    command,
    ...base,
    inputPath: inputPath ?? path.join(base.runtimeDirectory, "today-input.json"),
    mode,
  };
}

function parseTodayInteger(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new TodayRuntimeInputError("invalid_input", "Today operation counts must be integers.");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new TodayRuntimeInputError("invalid_input", "Today operation counts are too large.");
  }
  return parsed;
}

function parseTodayRetentionCount(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new TodayRuntimeInputError("invalid_input", "Today backup retention must be an integer.");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 2 || parsed > 365) {
    throw new TodayRuntimeInputError(
      "invalid_input",
      "Today backup retention must preserve between 2 and 365 snapshots.",
    );
  }
  return parsed;
}

function renderTimelineHuman(result: TemporalQueryResult): string {
  const lines = [
    `OSBORN Brain timeline: ${result.state.toUpperCase()}`,
    `Subject: ${result.subject_canonical_id}`,
    `Predicate: ${result.predicate}`,
    `As of: ${result.as_of}`,
    `Offsets: required=${result.required_event_offset}, projection=${result.projection_offset ?? "missing"}`,
  ];
  for (const assertion of result.assertions) {
    lines.push(
      `- ${JSON.stringify(assertion.value)} [${assertion.valid_from}, ${assertion.valid_to ?? "open"})`,
      `  Evidence: ${assertion.evidence.path}#${assertion.evidence.anchor} (${assertion.evidence.event_id})`,
    );
  }
  for (const gap of result.gaps) lines.push(`Gap: ${gap}`);
  return lines.join("\n");
}

function parseSensitivity(value: string): Sensitivity {
  if (
    value === "public" ||
    value === "internal" ||
    value === "sensitive" ||
    value === "restricted"
  ) {
    return value;
  }
  throw new CaptureValidationError("invalid_sensitivity", "Capture sensitivity is invalid.");
}

function helpText(): string {
  return `Usage: brain <capture|doctor|timeline|today> [options]

Commands:
  capture                       Capture non-sensitive text through the OSBORN pipeline
  doctor                        Report content, ledger, projection, and engine health
  timeline                      Query authoritative temporal assertions as of a UTC time
  today deliver                Generate and deliver today's 0-3 cards (dry-run by default)
  today refresh                Refresh registry and offset from the authoritative ledger
  today receipts               Pull PA Telegram callbacks into feedback and C-09 evidence
  today operations             Record explicit same-day maintenance and Review Queue facts
  today backup                 Create a checksummed C-09 state snapshot
  today verify-backup          Verify a backup manifest and every state file
  today restore                Restore a backup into a new, absent runtime target

Capture options:
  --text <text>                 Text to capture; reads stdin when omitted
  --title <title>               Optional title; defaults to the first non-empty line
  --runtime-dir <absolute>      Runtime root (default: ./runtime)
  --idempotency-key <key>       Optional stable retry key; content hash is the default
  --sensitivity internal        P0 accepts internal only; never defaults to public
  --json                        Emit machine-readable JSON

Doctor options:
  --runtime-dir <absolute>      Runtime containing ledger.sqlite
  --gbrain-home <absolute>      Isolated projection home (default: runtime/gbrain-home)
  --gbrain-upstream <absolute>  Frozen official gbrain checkout
  --json                        Emit the strict doctor JSON report

Timeline options:
  --runtime-dir <absolute>      Runtime containing ledger.sqlite and timeline.sqlite
  --canonical-id <cnt_...>      Temporal assertion subject
  --predicate <name>            Predicate such as project.scope
  --as-of <UTC timestamp>       Required explicit historical query time
  --rebuild                     Rebuild temporal projection from the ledger before reading
  --json                        Emit the strict timeline JSON result

Today options:
  --runtime-dir <absolute>      Runtime state root (default: ./runtime)
  --input <absolute>            Strict Today input snapshot (default: runtime/today-input.json)
  --maintenance-minutes <n>     Explicit same-day operator maintenance time
  --queue-opening <n>           Explicit Review Queue opening count
  --queue-arrivals <n>          Explicit Review Queue arrival count
  --queue-handled <n>           Explicit Review Queue handled count
  --queue-closing <n>           Explicit closing count; queue arithmetic must reconcile
  --backup-root <absolute>      Backup root (default: ~/.osborn/backups/brain-today)
  --retain <2-365>              Verified snapshot count to retain (default: 30)
  --manifest <absolute>         Backup manifest for verification or recovery
  --target-runtime <absolute>   New recovery target; live runtime is never overwritten
  --pa-base-url <HTTPS URL>     PA bridge base URL (default: OSBORN_PA_BASE_URL or humaner.me)
  --dry-run                     Render without credentials, network, events, or C-09 evidence
  --live                        Deliver through PA; reads CRON_SECRET only from the environment
  --json                        Emit machine-readable delivery or receipt result
  --help                        Show this help`;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof CaptureValidationError) {
    console.error(JSON.stringify({ error: error.code, message: error.message }));
    process.exitCode = 2;
  } else if (error instanceof DoctorValidationError) {
    console.error(JSON.stringify({ error: error.code, message: error.message }));
    process.exitCode = 2;
  } else if (error instanceof TemporalProjectionError) {
    console.error(JSON.stringify({ error: error.code, message: error.message }));
    process.exitCode =
      error.code === "invalid_query" || error.code === "invalid_database_path" ? 2 : 1;
  } else if (error instanceof TodayRuntimeInputError) {
    console.error(JSON.stringify({ error: error.code, message: error.message }));
    process.exitCode = 2;
  } else if (error instanceof TodayBriefValidationError) {
    console.error(JSON.stringify({ error: error.code, message: error.message }));
    process.exitCode = 2;
  } else if (error instanceof TodayDeliveryError) {
    console.error(JSON.stringify({ error: error.code, message: error.message }));
    process.exitCode = error.code === "delivery_failed" ? 1 : 2;
  } else if (error instanceof TodayInputRefreshError) {
    console.error(JSON.stringify({ error: error.code, message: error.message }));
    process.exitCode = 2;
  } else if (error instanceof TodayStateBackupError) {
    console.error(JSON.stringify({ error: error.code, message: error.message }));
    process.exitCode = error.code === "backup_tampered" ? 1 : 2;
  } else if (error instanceof PaTelegramBridgeError) {
    console.error(JSON.stringify({ error: error.code, message: error.message }));
    process.exitCode = error.code === "invalid_configuration" ? 2 : 1;
  } else {
    const doctor = process.argv[2] === "doctor";
    const timeline = process.argv[2] === "timeline";
    const today = process.argv[2] === "today";
    console.error(
      JSON.stringify({
        error: doctor
          ? "doctor_failed"
          : timeline
            ? "timeline_failed"
            : today
              ? "today_failed"
              : "capture_failed",
        message: doctor
          ? "Doctor failed."
          : timeline
            ? "Timeline failed."
            : today
              ? "Today failed."
              : "Capture failed.",
      }),
    );
    process.exitCode = 1;
  }
}
