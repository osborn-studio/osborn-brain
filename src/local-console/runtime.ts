import { execFile } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Ajv from "ajv";
import runtimeSchema from "../../config/local-runtime.schema.json" with { type: "json" };
import semanticSchema from "../../config/local-semantic-score.schema.json" with { type: "json" };
import { hashBytes } from "../capture/local-source.ts";
import { MachineBudget } from "../cloud-machine/budget.ts";
import type { BrainModel } from "../cloud-machine/models.ts";
import { type CloudMachineConfig, machineOwners } from "../cloud-machine/owners.ts";
import { machineProcessor } from "../cloud-machine/processor.ts";
import { startMachineRunner } from "../cloud-machine/runner.ts";
import { checkPaEgress, paMachineRequest } from "../cloud-machine/transport.ts";
import { MachineWorker } from "../cloud-machine/worker.ts";
import { setActiveSeal } from "../security/content-seal.ts";
import { fenceSocketPath, startFenceServer } from "../security/fence.ts";
import { sealingPaths } from "../security/paths.ts";
import {
  ensureSealDirectories,
  openSealRuntime,
  type SealRuntime,
  sweepIntake,
} from "../security/seal-runtime.ts";
import { runStartupChecks } from "../security/startup-guard.ts";
import { ShadowQueue } from "../shadow-review/queue.ts";
import { ArtifactStore } from "./artifacts.ts";
import { FixedBackupControl } from "./backup-control.ts";
import { ConsoleControl } from "./control.ts";
import { CURATOR_PACKAGE, CuratorRuntime, type SpawnCurator, spawnCurator } from "./curation.ts";
import {
  checkDeepSeekEgress,
  deepSeekEgressFetch,
  EGRESS_CREDENTIAL_PLACEHOLDER,
} from "./deepseek-egress.ts";
import { DeepSeekProvider } from "./deepseek-provider.ts";
import { ImaInbox } from "./ima-inbox.ts";
import type { ImaInboxConfig } from "./inbox-types.ts";
import {
  acquireInstanceLock,
  currentIdentity,
  type ProcessProbe,
  privateDirectory,
  processLiveness,
  safeRuntimePath,
  startupLiveness,
} from "./instance-lock.ts";
import { ArticlePipeline } from "./pipeline.ts";
import {
  ClaudeCliProvider,
  PROVIDER_DEFAULTS,
  type SpawnProvider,
  spawnClaudeProcess,
} from "./provider.ts";
import { CURATOR_WIRE_SCHEMA } from "./quote-references.ts";
import { ArticleReader } from "./reader.ts";
import { startConsole } from "./server.ts";
import { LocalConsoleStore } from "./store.ts";

export const PUBLIC_CONSOLE_URL = "http://127.0.0.1:43127/";
export const GRACEFUL_WINDOW_MS = 270_000;
interface Binary {
  path: string;
  version: string;
}
export interface RuntimeConfig {
  schema_version: 1;
  service: { label: "com.osborn.brain-local"; uid: number; port: 43127 };
  runtime_root: string;
  source_roots: string[];
  independent_backup_root?: string;
  ima_inbox?: ImaInboxConfig;
  shadow_review?: { max_calls: number };
  cloud_machine?: CloudMachineConfig;
  provider?: {
    kind: "deepseek-api";
    model: BrainModel;
    transport?: "unix-egress";
  };
  dependencies: {
    bun: Binary;
    claude: Binary;
    python: Binary;
    curator: {
      package_root: string;
      release_manifest: string;
      version: string;
      release_digest: string;
    };
  };
}
const validate = new Ajv({ strict: true, allErrors: true }).compile<RuntimeConfig>(runtimeSchema);
const execute = promisify(execFile);
const managedNames = [
  "sources",
  "artifacts",
  "receipts",
  "logs",
  "config",
  "backups",
  "provider-work",
  "curator-work",
] as const;
function overlap(a: string, b: string) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}
function disjoint(roots: string[]) {
  for (let i = 0; i < roots.length; i++)
    for (const b of roots.slice(i + 1))
      if (overlap(roots[i] ?? "", b)) throw new Error("path_overlap");
}
function regular(file: string, privateFile = false, missing = false) {
  const info = safeRuntimePath(file, missing);
  if (info === null && missing) return;
  if (
    !info?.isFile() ||
    info.nlink !== 1 ||
    (privateFile && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
  )
    throw new Error("unsafe_file");
}
function read(file: string, limit: number) {
  regular(file);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (fstatSync(fd).size > limit) throw new Error("unsafe_file");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
function packageCheck(config: RuntimeConfig) {
  const curator = config.dependencies.curator;
  const found: string[] = [];
  function walk(dir: string, relative = "") {
    const info = safeRuntimePath(dir);
    if (!info?.isDirectory() || (info.mode & 0o222) !== 0 || info.uid !== process.getuid?.())
      throw new Error();
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name),
        rel = relative + name;
      const entry = safeRuntimePath(file);
      if (entry?.isDirectory()) walk(file, `${rel}/`);
      else {
        if (
          !entry?.isFile() ||
          entry.nlink !== 1 ||
          entry.uid !== process.getuid?.() ||
          (entry.mode & 0o222) !== 0
        )
          throw new Error();
        const expected = (CURATOR_PACKAGE.files as Record<string, string>)[rel];
        if (!expected || hashBytes(read(file, 2 * 1024 * 1024)) !== expected) throw new Error();
        found.push(rel);
      }
    }
  }
  try {
    const manifest = safeRuntimePath(curator.release_manifest);
    if (
      !manifest?.isFile() ||
      manifest.uid !== process.getuid?.() ||
      (manifest.mode & 0o222) !== 0 ||
      hashBytes(read(curator.release_manifest, 2 * 1024 * 1024)) !==
        CURATOR_PACKAGE.release_manifest_sha256
    )
      throw new Error();
    walk(curator.package_root);
    if (found.sort().join() !== Object.keys(CURATOR_PACKAGE.files).sort().join()) throw new Error();
  } catch {
    throw new Error("package_drift");
  }
}
/** Read-only validation. Provisioning belongs to the later installer task. */
export async function readRuntimeConfig(file: string): Promise<RuntimeConfig> {
  regular(file, true);
  let data: unknown;
  try {
    data = JSON.parse(read(file, 64 * 1024).toString("utf8"));
  } catch {
    throw new Error("invalid_config");
  }
  if (!validate(data)) throw new Error("invalid_config");
  const config = structuredClone(data);
  if (
    config.cloud_machine &&
    (config.provider?.transport !== "unix-egress" ||
      config.ima_inbox ||
      config.source_roots.length !== 1)
  )
    throw new Error("invalid_config");
  if (config.cloud_machine) {
    // Owners (or the legacy scalar form), unique users and budget ids, one tariff model.
    let owners: ReturnType<typeof machineOwners>;
    try {
      owners = machineOwners(config.cloud_machine);
    } catch {
      throw new Error("invalid_config");
    }
    if (owners.some((o) => o.budget && o.budget.model !== config.provider?.model))
      throw new Error("invalid_config");
  }
  // The cloud/unix-egress sandbox has no TypeSafe route; never bypass it with direct fetch.
  if (
    config.shadow_review &&
    (config.cloud_machine || config.provider?.transport === "unix-egress")
  )
    throw new Error("invalid_config");
  if (config.shadow_review) {
    regular(path.join(config.runtime_root, "config", "jev-grants.json"), true);
    regular(path.join(config.runtime_root, "config", "typesafe.json"), true);
  }
  if (config.service.uid !== process.getuid?.() || process.geteuid?.() !== config.service.uid)
    throw new Error("wrong_user");
  privateDirectory(config.runtime_root);
  let inspected = 0;
  function privateTree(dir: string) {
    privateDirectory(dir);
    for (const name of readdirSync(dir)) {
      if (++inspected > 100_000) throw new Error("runtime_inventory_limit");
      const file = path.join(dir, name);
      const info = safeRuntimePath(file);
      if (info?.isDirectory()) privateTree(file);
      else regular(file, true);
    }
  }
  // A sealed host also keeps its encrypted PA intake under the runtime root.
  const sealed = config.cloud_machine?.sealing !== undefined;
  const managed: readonly string[] = sealed ? [...managedNames, "intake"] : managedNames;
  for (const name of managed) privateTree(path.join(config.runtime_root, name));
  for (const source of config.source_roots)
    if (!safeRuntimePath(source)?.isDirectory()) throw new Error("source_unavailable");
  disjoint([
    config.runtime_root,
    ...config.source_roots,
    ...(config.independent_backup_root ? [config.independent_backup_root] : []),
  ]);
  if (config.independent_backup_root) privateDirectory(config.independent_backup_root);
  const c = config.dependencies.curator;
  const leaves = [
    ...managed.map((name) => path.join(config.runtime_root, name)),
    path.join(config.runtime_root, "brain.sqlite"),
    path.join(config.runtime_root, "restore-candidate"),
  ];
  disjoint([...leaves, c.package_root, path.dirname(c.release_manifest)]);
  for (const binary of [
    config.dependencies.bun,
    config.dependencies.claude,
    config.dependencies.python,
  ]) {
    for (const leaf of [
      ...leaves,
      c.package_root,
      path.dirname(c.release_manifest),
      ...(config.independent_backup_root ? [config.independent_backup_root] : []),
    ])
      if (overlap(binary.path, leaf)) throw new Error("path_overlap");
  }
  for (const leaf of leaves.filter((leaf) => leaf !== path.join(config.runtime_root, "config")))
    if (overlap(file, leaf)) throw new Error("path_overlap");
  if (config.independent_backup_root)
    disjoint([
      config.independent_backup_root,
      c.package_root,
      path.dirname(c.release_manifest),
      file,
    ]);
  if (config.ima_inbox) {
    const { root, captured_after } = config.ima_inbox;
    // A removable IMA volume may be offline. Validate the configured spelling and
    // protected boundaries here; the scanner checks every actual path at scan time.
    if (
      !path.isAbsolute(root) ||
      path.normalize(root) !== root ||
      path.resolve(root) !== root ||
      root === "/" ||
      !root.isWellFormed() ||
      [...root].some(
        (character) =>
          character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 || character === "\\",
      )
    )
      throw new Error("unsafe_path");
    if (
      !Number.isFinite(Date.parse(captured_after)) ||
      new Date(captured_after).toISOString() !== captured_after
    )
      throw new Error("invalid_config");
    for (const protectedPath of [
      config.runtime_root,
      c.package_root,
      path.dirname(c.release_manifest),
      file,
      ...Object.values(config.dependencies).flatMap((dependency) =>
        "path" in dependency ? [dependency.path] : [],
      ),
      ...(config.independent_backup_root ? [config.independent_backup_root] : []),
    ])
      if (overlap(root, protectedPath)) throw new Error("path_overlap");
  }
  for (const source of config.source_roots)
    for (const dep of [
      c.package_root,
      c.release_manifest,
      file,
      ...Object.values(config.dependencies).flatMap((d) => ("path" in d ? [d.path] : [])),
    ])
      if (overlap(source, dep)) throw new Error("path_overlap");
  if (readdirSync(path.join(config.runtime_root, "provider-work")).length)
    throw new Error("provider_cwd_not_empty");
  for (const suffix of ["", "-wal", "-shm"])
    regular(path.join(config.runtime_root, `brain.sqlite${suffix}`), true, true);
  const backupConfigPath = path.join(config.runtime_root, "config", "local-console.json");
  regular(backupConfigPath, true);
  try {
    const backupConfig = JSON.parse(read(backupConfigPath, 4096).toString("utf8")) as Record<
      string,
      unknown
    >;
    if (
      Object.keys(backupConfig).sort().join() !== "concurrency,port,schema_version" ||
      backupConfig.schema_version !== 1 ||
      backupConfig.port !== 43127 ||
      backupConfig.concurrency !== 1
    )
      throw new Error();
  } catch {
    throw new Error("invalid_config");
  }
  const candidate = safeRuntimePath(path.join(config.runtime_root, "restore-candidate"), true);
  if (candidate) privateDirectory(path.join(config.runtime_root, "restore-candidate"));
  for (const binary of [
    config.dependencies.bun,
    config.dependencies.claude,
    config.dependencies.python,
  ]) {
    try {
      regular(binary.path);
      accessSync(binary.path, constants.R_OK | constants.X_OK);
    } catch {
      throw new Error("dependency_unavailable");
    }
  }
  const [major, minor] = config.dependencies.python.version.split(".").map(Number);
  if (major !== 3 || (minor ?? 0) < 9) throw new Error("dependency_version");
  packageCheck(config);
  return config;
}
async function dependencies(config: RuntimeConfig) {
  for (const [name, binary] of Object.entries(config.dependencies)) {
    if (!("path" in binary)) continue;
    try {
      const result = await execute(binary.path, ["--version"], {
        shell: false,
        cwd: path.join(config.runtime_root, "provider-work"),
        timeout: 5000,
        maxBuffer: 4096,
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      });
      const output = result.stdout.trim();
      const expected =
        name === "python"
          ? `Python ${binary.version}`
          : name === "claude"
            ? `${binary.version} (Claude Code)`
            : binary.version;
      if (output !== expected || result.stderr.trim()) throw new Error();
    } catch {
      throw new Error("dependency_version");
    }
  }
}
/** Trusted process transport seams for synthetic tests, never JSON/HTTP configuration. */
export interface RuntimeOptions {
  listen?: typeof startConsole;
  probe?: ProcessProbe;
  providerSpawn?: SpawnProvider;
  shadowFetch?: typeof fetch;
  curatorSpawn?: SpawnCurator;
  gracefulWindowMs?: number;
  /** Tests: replaces the key/tombstone/ledger machinery of a sealed host. */
  sealRuntime?: SealRuntime;
  inboxFactory?: (
    store: LocalConsoleStore,
    config: ImaInboxConfig,
  ) => Pick<ImaInbox, "start" | "scan" | "view" | "source" | "stop">;
}
function components(
  config: RuntimeConfig,
  store: LocalConsoleStore,
  databasePath: string,
  options: RuntimeOptions,
  shadow?: ShadowQueue,
  sealRuntime?: SealRuntime,
) {
  const root = config.runtime_root;
  // Providers may return a timeout/error before the killed child is reaped. The process
  // boundary must retain ownership until those transports have actually settled as well.
  const children = new Set<Promise<void>>();
  function track<T extends { exited: Promise<number> }>(child: T): T {
    const reaped = child.exited.then(
      () => {},
      () => {},
    );
    children.add(reaped);
    void reaped.then(() => children.delete(reaped));
    return child;
  }
  const outputSchemas = {
    score: semanticSchema,
    curate: CURATOR_WIRE_SCHEMA,
    synthesize: {
      type: "object",
      additionalProperties: false,
      properties: {},
      not: { type: "object", additionalProperties: false, properties: {} },
    },
  };
  let apiKey = "";
  if (config.provider?.transport === "unix-egress") {
    checkDeepSeekEgress();
    apiKey = EGRESS_CREDENTIAL_PLACEHOLDER;
  } else if (config.provider?.kind === "deepseek-api") {
    const credentialFile = path.join(root, "config", "deepseek.json");
    try {
      regular(credentialFile, true);
      const credential = JSON.parse(read(credentialFile, 4096).toString("utf8"));
      if (
        credential.provider !== "deepseek" ||
        credential.api_type !== "standard" ||
        typeof credential.api_key !== "string"
      )
        throw new Error();
      apiKey = credential.api_key;
    } catch {
      throw new Error("dependency_unavailable");
    }
  }
  const provider =
    config.provider?.kind === "deepseek-api"
      ? new DeepSeekProvider({
          apiKey,
          outputSchemas,
          ...(config.provider.transport === "unix-egress" ? { fetch: deepSeekEgressFetch } : {}),
        })
      : new ClaudeCliProvider({
          cwd: path.join(root, "provider-work"),
          sourceRoots: config.source_roots,
          // IMA is optional/removable: the provider works from registered snapshots.
          // Its fixed private cwd is already disjoint from ima_inbox in runtime validation;
          // putting that offline root into provider guards would force a realpath at dispatch.
          vaultRoots: [],
          binary: config.dependencies.claude.path,
          // Synthesis has no runtime operation in T07a1. A closed deny schema prevents accidental output acceptance.
          outputSchemas,
          timeoutMs: PROVIDER_DEFAULTS.timeoutMs,
          maxBudgetUsd: PROVIDER_DEFAULTS.maxBudgetUsd,
          spawn: (spec) => track((options.providerSpawn ?? spawnClaudeProcess)(spec)),
        });
  const curator = new CuratorRuntime({
    pythonPath: config.dependencies.python.path,
    packageRoot: config.dependencies.curator.package_root,
    releaseManifest: config.dependencies.curator.release_manifest,
    workRoot: path.join(root, "curator-work"),
    artifactRoot: path.join(root, "artifacts"),
    snapshotRoot: path.join(root, "sources"),
    sourceRoots: config.source_roots,
    spawn: (spec) => track((options.curatorSpawn ?? spawnCurator)(spec)),
  });
  const artifacts = new ArtifactStore({
    artifactRoot: path.join(root, "artifacts"),
    sourceRoots: config.source_roots,
    userOf: (versionId) => store.sealOwner(versionId),
  });
  if (sealRuntime) {
    // Intermediates never outlive a run: sealed intake and the helper's work files.
    sweepIntake(sealRuntime.paths.intakeDir);
    try {
      curator.purgeWork();
    } catch {
      // Left for the next task if a helper is still being reaped.
    }
  }
  const reader = new ArticleReader(store, artifacts);
  const machine = config.cloud_machine
    ? (() => {
        checkPaEgress();
        const intakeRoot = config.source_roots[0];
        if (!intakeRoot || !config.provider) throw new Error("invalid_config");
        privateDirectory(intakeRoot);
        const owners = machineOwners(config.cloud_machine);
        // Tenant mode (owners[]) scopes every budget record to its user; the legacy scalar form
        // keeps the historical `runtime` binding until `configure_machine.py migrate-owners`.
        const tenantMode = config.cloud_machine.owners !== undefined;
        const budgets = new Map<string, MachineBudget>();
        for (const owner of owners)
          if (owner.budget)
            budgets.set(
              owner.user,
              new MachineBudget(store, owner.budget, tenantMode ? owner.user : undefined),
            );
        const machineWorker = new MachineWorker({
          owners: owners.map((owner) => {
            const budget = budgets.get(owner.user);
            return {
              user: owner.user,
              maxJobs: owner.max_jobs,
              ...(budget
                ? {
                    budget: {
                      status: () => budget.status(),
                      canStart: () => budget.canStart(),
                      reconcile: (expected: number, accounted: number, evidence: string) =>
                        budget.reconcile(expected, accounted, evidence),
                      markReconciliationRequired: () => budget.markStartup(),
                      usage: (ref, basis) => budget.jobUsage(ref, basis),
                      bound: () => budget.articleBound(),
                    },
                  }
                : {}),
            };
          }),
          pendingFeedback: config.cloud_machine.pending_feedback ?? false,
          ...(sealRuntime
            ? {
                isErasing: (user: string) => sealRuntime.isErased(user),
                drainHook: async () => {
                  await curator.purgeWorkWhenIdle();
                },
              }
            : {}),
          model: config.provider.model,
          store,
          process: machineProcessor({
            store,
            provider,
            curator,
            artifacts,
            reader,
            intakeRoot,
            ...(sealRuntime ? { sealedIntakeRoot: sealRuntime.paths.intakeDir } : {}),
            budgets: (user) => budgets.get(user),
            producerCommit: config.cloud_machine.producer_commit,
            model: config.provider.model,
          }),
        });
        // A restart may be an old-backup restore. Budgeted runtime never resumes
        // paid work automatically; operator reconciliation precedes resumption.
        if (budgets.size) {
          // Durable marker: a budget migration requires a reconciliation after the latest start.
          for (const budget of budgets.values()) budget.markStartup();
          machineWorker.requireBudgetReconciliation();
        }
        return machineWorker;
      })()
    : undefined;
  const backup = new FixedBackupControl({
    store,
    databasePath,
    snapshotRoot: path.join(root, "sources"),
    artifactRoot: path.join(root, "artifacts"),
    configFiles: [path.join(root, "config", "local-console.json")],
    internalBackupRoot: path.join(root, "backups"),
    restoreCandidateRoot: path.join(root, "restore-candidate"),
    ...(config.independent_backup_root
      ? { independentBackupRoot: config.independent_backup_root }
      : {}),
  });
  const inbox = config.ima_inbox
    ? (
        options.inboxFactory ??
        ((sourceStore, sourceConfig) => new ImaInbox(sourceStore, sourceConfig))
      )(store, config.ima_inbox)
    : undefined;
  const control = new ConsoleControl({
    ...(machine ? { cloudMachineMode: true, machineControl: machine } : {}),
    ...(config.provider ? { defaultModel: config.provider.model } : {}),
    store,
    reader,
    backupControl: backup,
    ...(inbox ? { inbox } : {}),
    pipeline: (input) => {
      if (
        (input.model ?? PROVIDER_DEFAULTS.model) !==
        (config.provider?.model ?? PROVIDER_DEFAULTS.model)
      )
        throw new Error("invalid_input");
      return new ArticlePipeline({
        store,
        provider,
        curator,
        artifacts,
        ...(shadow ? { shadowQueue: shadow } : {}),
      });
    },
  });
  return { control, backup, inbox, machine, drainChildren: () => Promise.all(children) };
}
export async function checkRuntime(file: string) {
  const config = await readRuntimeConfig(file);
  await dependencies(config);
  // Exercise the exact composition with an ephemeral Store, never open/migrate the business DB.
  const temp = mkdtempSync(path.join(realpathSync(tmpdir()), "osborn-runtime-check-"));
  let store: LocalConsoleStore | undefined;
  try {
    const database = path.join(temp, "check.sqlite");
    store = new LocalConsoleStore({
      path: database,
      snapshots: path.join(config.runtime_root, "sources"),
    });
    components(config, store, database, {});
  } finally {
    store?.close();
    rmSync(temp, { recursive: true, force: true });
  }
  return {
    ok: true,
    schema_version: 1,
    command: "check",
    url: PUBLIC_CONSOLE_URL,
    dependencies: "verified",
    composition: "verified",
    provider_auth: "not_checked",
    model_work: "not_started",
  };
}
export async function serveRuntime(file: string, options: RuntimeOptions = {}) {
  const window = options.gracefulWindowMs ?? GRACEFUL_WINDOW_MS;
  if (!Number.isSafeInteger(window) || window < 1 || window > GRACEFUL_WINDOW_MS)
    throw new Error("invalid_graceful_window");
  const config = await readRuntimeConfig(file);
  await dependencies(config);
  if (config.dependencies.bun.path !== realpathSync(process.execPath) || Bun.version !== "1.3.13")
    throw new Error("dependency_version");
  const identity = currentIdentity(options.probe);
  const lock = acquireInstanceLock(config.runtime_root, identity, (i) =>
    processLiveness(i, options.probe),
  );
  let store: LocalConsoleStore | undefined;
  let server: ReturnType<typeof startConsole> | undefined;
  let scanner: Pick<ImaInbox, "start" | "scan" | "view" | "source" | "stop"> | undefined;
  let machineRunner: ReturnType<typeof startMachineRunner> | undefined;
  let shadow: ShadowQueue | undefined;
  let fenceServer: ReturnType<typeof startFenceServer> | undefined;
  // Per-user sealing (spec 7.4): installed before the store is opened so every read can decrypt.
  let sealRuntime = options.sealRuntime;
  const sealing = config.cloud_machine?.sealing;
  if (sealing) {
    const paths = sealingPaths(config.runtime_root);
    ensureSealDirectories(paths);
    sealRuntime ??= openSealRuntime(paths, { allowCreate: true });
    setActiveSeal(sealRuntime.seal);
  }
  try {
    const database = path.join(config.runtime_root, "brain.sqlite");
    store = new LocalConsoleStore({
      path: database,
      snapshots: path.join(config.runtime_root, "sources"),
      startupIdentity: JSON.stringify(identity),
    });
    let pendingErases: Awaited<ReturnType<typeof runStartupChecks>>["pending"] = [];
    if (sealRuntime && config.cloud_machine) {
      const sealed = sealRuntime;
      const liveStore = store;
      try {
        ({ pending: pendingErases } = await runStartupChecks({
          ops: sealed.ops,
          keys: sealed.keys,
          tombstones: sealed.tombstones,
          // The sandboxed service has no network: it consumes the operator's watermark proof.
          proofFile: sealed.paths.watermarkProof,
          restoreSessionFile: sealed.paths.restoreSession,
          owners: machineOwners(config.cloud_machine).map((owner) => owner.user),
          hasData: (user) => liveStore.hasUserData(user),
        }));
      } catch (error) {
        console.error(
          JSON.stringify({
            component: "brain-seal",
            state: "startup_refused",
            reason: (error as { code?: string }).code ?? "startup_check_failed",
          }),
        );
        throw error;
      }
    }
    // Key checks come first: recovery marks sources of tenants without a key unavailable.
    store.recoverAttempts((_worker, startup) => {
      const state = startupLiveness(startup, options.probe);
      if (state !== false)
        throw new Error(state === true ? "instance_active" : "instance_liveness_unknown");
      return false;
    });
    store.recoverSnapshots();
    if (config.shadow_review) {
      const sourceStore = store;
      const readPrivate = (name: string) => {
        const file = path.join(config.runtime_root, "config", name);
        regular(file, true);
        return JSON.parse(read(file, 262144).toString("utf8"));
      };
      shadow = new ShadowQueue({
        root: path.join(config.runtime_root, "receipts", "jev-shadow"),
        maxCalls: config.shadow_review.max_calls,
        grant: () => readPrivate("jev-grants.json"),
        apiKey: () => {
          const credential = readPrivate("typesafe.json");
          if (credential.provider !== "typesafe" || typeof credential.api_key !== "string")
            throw new Error("invalid_shadow_credential");
          return credential.api_key;
        },
        canDispatch: () => !sourceStore.isPaused(),
        ...(options.shadowFetch ? { fetch: options.shadowFetch } : {}),
      });
    }
    const { control, backup, inbox, machine, drainChildren } = components(
      config,
      store,
      database,
      options,
      shadow,
      sealRuntime,
    );
    scanner = inbox;
    server = (options.listen ?? startConsole)({
      port: config.service.port,
      // The unix-egress sandbox is the cloud runtime: serve on the cloud console hostname.
      cloudConsole: config.provider?.transport === "unix-egress",
      runtimeDir: config.runtime_root,
      sourceDir: config.source_roots[0] ?? "",
      production: true,
      control,
      backupControl: backup,
    });
    inbox?.start();
    shadow?.start();
    backup.rediscover();
    if (!store.isPaused()) control.resume();
    if (machine) machineRunner = startMachineRunner(machine, store, config.runtime_root);
    if (machine && sealRuntime) {
      const sealed = sealRuntime;
      fenceServer = startFenceServer(fenceSocketPath(config.runtime_root), machine, (user) =>
        sealed.keys.forget(user),
      );
      // An unfinished erase is resumed once at start; `brain-erase resume` also works offline.
      if (pendingErases.length && sealed.ledger) {
        const runner = sealed.eraseRunner({
          request: paMachineRequest,
          fence: async (user) => machine.fenceTenant(user),
        });
        for (const op of pendingErases)
          void runner.resume(op.op_id).catch((error) =>
            console.error(
              JSON.stringify({
                component: "brain-erase",
                state: "resume_pending",
                reason: (error as { code?: string }).code ?? "erase_resume_failed",
              }),
            ),
          );
      }
    }
    const liveStore = store,
      liveServer = server;
    let closing: Promise<{ timed_out: boolean; lock_released: boolean }> | undefined;
    return {
      store,
      control,
      backup,
      inbox,
      shadow,
      server,
      shutdown() {
        closing ??= (async () => {
          // Clear the collector timer synchronously before waiting on accepted HTTP work.
          const inboxStopped = inbox?.stop();
          fenceServer?.stop();
          const machineStopped = machineRunner?.stop();
          const shadowStopped = shadow?.stop();
          void inboxStopped?.catch(() => {});
          control.beginDrain();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const drained = (async () => {
            // Stop accepting connections and finish accepted handlers first. An accepted POST
            // can still start a backup after reading its body; observe drains only afterwards.
            await liveServer.stop(false);
            if (inboxStopped) await inboxStopped;
            if (machineStopped) await machineStopped;
            if (shadowStopped) await shadowStopped;
            await Promise.all([control.idle(), backup.idle()]);
            await drainChildren();
            return true;
          })();
          const complete = await Promise.race([
            drained,
            new Promise<false>((resolve) => {
              timer = setTimeout(() => resolve(false), window);
            }),
          ]);
          clearTimeout(timer);
          // Timed-out child work may still write: retain Store and lock until the CLI exits.
          // Durable leases/dispatch reservations remain for positive-liveness recovery.
          if (!complete) {
            backup.abort();
            return { timed_out: true, lock_released: false };
          }
          shadow?.close();
          liveStore.close(true);
          if (sealing) setActiveSeal(null);
          return { timed_out: false, lock_released: lock.release() };
        })();
        return closing;
      },
    };
  } catch (error) {
    fenceServer?.stop();
    if (sealing) setActiveSeal(null);
    await server?.stop(true);
    await scanner?.stop();
    await machineRunner?.stop();
    await shadow?.stop();
    shadow?.close();
    store?.close();
    lock.release();
    throw error;
  }
}
const publicErrors = new Set([
  "invalid_config",
  "wrong_user",
  "unsafe_path",
  "unsafe_file",
  "runtime_not_private",
  "source_unavailable",
  "path_overlap",
  "provider_cwd_not_empty",
  "dependency_unavailable",
  "dependency_version",
  "package_drift",
  "instance_identity_invalid",
  "instance_active",
  "instance_liveness_unknown",
  "instance_lock_unsafe",
  "runtime_drain_incomplete",
  "runtime_inventory_limit",
]);
export function runtimeError(error: unknown): string {
  if (
    error instanceof Error &&
    ((error as NodeJS.ErrnoException).code === "EADDRINUSE" ||
      (error.cause as NodeJS.ErrnoException | undefined)?.code === "EADDRINUSE")
  )
    return "port_unavailable";
  return error instanceof Error && publicErrors.has(error.message)
    ? error.message
    : "runtime_unavailable";
}
