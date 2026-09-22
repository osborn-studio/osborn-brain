#!/usr/bin/env bun
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { ArtifactStore } from "../local-console/artifacts.ts";
import { ConsoleControl } from "../local-console/control.ts";
import { ArticleReader } from "../local-console/reader.ts";
import { startConsole } from "../local-console/server.ts";
import { LocalConsoleStore } from "../local-console/store.ts";
import { createBridgeConsole } from "../pa-bridge/console.ts";
import {
  canonicalize,
  parseStrict,
  type Scope,
  type TrustedConfig,
  validate,
  verifySourcePackDirectory,
} from "../pa-bridge/contracts.ts";
import { BrainBridge } from "../pa-bridge/service.ts";
import { ShadowStore } from "../pa-bridge/shadow.ts";
import { createShadowConsole } from "../pa-bridge/shadow-console.ts";

const FIXTURES = path.resolve(import.meta.dir, "../../tests/fixtures/pa-bridge/s1");
export const DEMO_SCOPE: Scope = {
  user_id: "11111111-1111-4111-8111-111111111111",
  workspace_id: null,
};
export const DEMO_PERIOD = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const MARKER = ".brain-s2-demo.json";
const LOCK = ".brain-s2-demo.lock";
const marker = {
  format: "brain-s2-demo/1.0",
  material: "authored-engineering-fixture",
  owner_scope: DEMO_SCOPE,
  actor_binding: { external_actor: DEMO_SCOPE.user_id, local_actor: "owner" },
  external_processing: "deny",
  budget_micros: 0,
};
type Arguments =
  | { command: "demo"; runtime: string; port: number }
  | {
      command: "verify-source";
      pack: string;
      config: string;
      owner: string;
      workspace: string | null;
    }
  | { command: "verify-result"; pack: string };

function fail(code: string): never {
  throw new Error(code);
}
function absolute(value: string | undefined): string {
  if (!value || !path.isAbsolute(value) || value.includes("\0")) fail("invalid_arguments");
  return path.resolve(value);
}
export function parseBridgeArguments(args: string[]): Arguments {
  const command = args[0];
  const flags: Record<string, string> = {};
  if ((args.length - 1) % 2 !== 0) fail("invalid_arguments");
  for (let index = 1; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key?.startsWith("--") || !value || Object.hasOwn(flags, key)) fail("invalid_arguments");
    flags[key] = value;
  }
  const exact = (required: string[], optional: string[] = []) => {
    if (
      required.some((key) => !Object.hasOwn(flags, key)) ||
      Object.keys(flags).some((key) => ![...required, ...optional].includes(key))
    )
      fail("invalid_arguments");
  };
  if (command === "demo") {
    exact(["--runtime"], ["--port"]);
    const raw = flags["--port"] ?? "0";
    if (!/^\d+$/.test(raw) || Number(raw) > 65535 || Number(raw) === 43127)
      fail("invalid_demo_port");
    return { command, runtime: absolute(flags["--runtime"]), port: Number(raw) };
  }
  if (command === "verify-source") {
    exact(["--pack", "--config", "--owner", "--workspace"]);
    const scope = validate<Scope>("Scope", {
      user_id: flags["--owner"],
      workspace_id: flags["--workspace"] === "null" ? null : flags["--workspace"],
    });
    return {
      command,
      pack: absolute(flags["--pack"]),
      config: absolute(flags["--config"]),
      owner: scope.user_id,
      workspace: scope.workspace_id,
    };
  }
  if (command === "verify-result") {
    exact(["--pack"]);
    return { command, pack: absolute(flags["--pack"]) };
  }
  return fail("invalid_arguments");
}

function readJson(file: string): unknown {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024)
    fail("unsafe_file");
  return parseStrict(readFileSync(file));
}
function configAt(file: string): TrustedConfig {
  const value = readJson(file) as TrustedConfig;
  if (!value || typeof value !== "object" || Object.keys(value).sort().join(",") !== "grant,rights")
    fail("invalid_schema");
  validate("RightsPolicy", value.rights);
  validate("ProcessingGrant", value.grant);
  return value;
}
function checkDirectory(directory: string) {
  const info = lstatSync(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.getuid && info.uid !== process.getuid())
  )
    fail("unsafe_runtime");
}
function ownedRuntime(runtime: string): () => void {
  const resolved = absolute(runtime);
  // Require an existing real parent. Never traverse aliases into a live runtime or Vault.
  const parent = path.dirname(resolved);
  if (realpathSync(parent) !== parent || parent === resolved) fail("unsafe_runtime");
  if (!existsSync(resolved)) mkdirSync(resolved, { mode: 0o700 });
  checkDirectory(resolved);
  if ((lstatSync(resolved).mode & 0o077) !== 0) fail("unsafe_runtime_permissions");
  const markerPath = path.join(resolved, MARKER);
  if (!existsSync(markerPath)) {
    if (readdirSync(resolved).length !== 0) fail("runtime_not_owned");
    writeFileSync(markerPath, `${canonicalize(marker)}\n`, { flag: "wx", mode: 0o600 });
  } else if (canonicalize(readJson(markerPath)) !== canonicalize(marker)) fail("runtime_not_owned");
  // Do not follow swapped child directories, hard links, databases or SQLite sidecars.
  for (const name of readdirSync(resolved)) {
    const item = lstatSync(path.join(resolved, name));
    if (item.isSymbolicLink() || (!item.isDirectory() && (!item.isFile() || item.nlink !== 1)))
      fail("unsafe_runtime");
  }
  const lock = path.join(resolved, LOCK);
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch {
    fail("runtime_busy");
  }
  const lockStat = lstatSync(lock);
  const owner = path.join(lock, "owner.json");
  writeFileSync(owner, JSON.stringify({ pid: process.pid, token: crypto.randomUUID() }), {
    mode: 0o600,
    flag: "wx",
  });
  return () => {
    const current = lstatSync(lock);
    if (current.isSymbolicLink() || current.ino !== lockStat.ino || current.dev !== lockStat.dev)
      fail("runtime_lock_changed");
    unlinkSync(owner);
    rmdirSync(lock);
  };
}

export async function startBridgeDemo(options: { runtime: string; port?: number }) {
  const input = parseBridgeArguments([
    "demo",
    "--runtime",
    options.runtime,
    "--port",
    String(options.port ?? 0),
  ]);
  if (input.command !== "demo") fail("invalid_arguments");
  const release = ownedRuntime(input.runtime);
  let store: LocalConsoleStore | undefined;
  let shadow: ShadowStore | undefined;
  try {
    const directories = Object.fromEntries(
      ["sources", "imports", "artifacts"].map((name) => {
        const directory = path.join(input.runtime, name);
        if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
        checkDirectory(directory);
        return [name, directory];
      }),
    ) as Record<"sources" | "imports" | "artifacts", string>;
    const database = path.join(input.runtime, "brain.sqlite");
    store = new LocalConsoleStore({ path: database, snapshots: directories.sources });
    shadow = new ShadowStore({
      databasePath: path.join(input.runtime, "shadow.sqlite"),
      mainDatabasePath: database,
    });
    const trustedConfig = configAt(path.join(FIXTURES, "persisted-sample-config.json"));
    const bridge = new BrainBridge({
      store,
      importsRoot: directories.imports,
      scope: DEMO_SCOPE,
      actorBinding: marker.actor_binding,
      trustedConfigs: [trustedConfig],
      shadow,
      materialMode: "fixture",
    });
    const receipt = await bridge.importPack(path.join(FIXTURES, "persisted-sample"));
    if (!["accepted", "duplicate"].includes(receipt.status))
      fail(receipt.error_code ?? "source_import_failed");
    shadow.openPeriod({
      actor_ref: DEMO_SCOPE.user_id,
      owner_scope: DEMO_SCOPE,
      evaluation_period_id: DEMO_PERIOD,
    });
    const mappings = bridge.mappings();
    const candidate = bridge.propose({
      idempotency_key: "s2_demo_initial_candidate_v1",
      question: "这个工程样例如何实现带引用、可恢复、可审阅的知识加工？",
      mapping_ids: mappings.map((mapping) => mapping.mapping_id),
      previous_revision_id: null,
      evaluation_period_id: DEMO_PERIOD,
    });
    const artifacts = new ArtifactStore({
      artifactRoot: directories.artifacts,
      sourceRoots: [directories.sources, directories.imports],
    });
    const control = new ConsoleControl({
      store,
      reader: new ArticleReader(store, artifacts),
      pipeline: () => {
        throw new Error("external_processing_denied");
      },
    });
    const extension = createBridgeConsole(bridge);
    extension.html = extension.html.replace(
      'id="bridge-period" required',
      `id="bridge-period" value="${DEMO_PERIOD}" readonly required`,
    );
    const shadowExtension = createShadowConsole({
      shadow,
      actor_ref: DEMO_SCOPE.user_id,
      owner_scope: DEMO_SCOPE,
      evaluation_period_id: DEMO_PERIOD,
      authorizeSourceRefs(refs) {
        for (const ref of refs) {
          const mapping = bridge
            .mappings()
            .find((row) => canonicalize(row.source_ref) === canonicalize(ref));
          if (!mapping) fail("scope_denied");
          bridge.config(mapping.source_record);
        }
      },
    });
    const normalHandle = extension.handle;
    extension.handle = async (request, url, sessions) =>
      (await normalHandle(request, url, sessions)) ??
      shadowExtension.handle(request, url, sessions);
    const server = startConsole({
      port: input.port,
      runtimeDir: input.runtime,
      sourceDir: directories.imports,
      control,
      extension,
    });
    let stopped = false;
    return {
      server,
      bridge,
      store,
      shadow,
      control,
      candidate,
      receipt,
      url: `${server.url.toString()}#brain-bridge`,
      async shutdown() {
        if (stopped) return;
        stopped = true;
        control.beginDrain();
        await server.stop(true);
        await control.idle();
        shadow?.close();
        store?.close(true);
        release();
      },
    };
  } catch (error) {
    shadow?.close();
    store?.close(true);
    release();
    throw error;
  }
}

const ERROR_CODES = new Set([
  "invalid_arguments",
  "invalid_demo_port",
  "unsafe_file",
  "unsafe_runtime",
  "unsafe_runtime_permissions",
  "runtime_not_owned",
  "runtime_busy",
  "runtime_lock_changed",
  "invalid_schema",
  "scope_denied",
  "policy_blocked",
  "digest_mismatch",
  "payload_digest_mismatch",
  "unsupported_schema",
  "invalid_json",
  "source_import_failed",
  "actor_binding_required",
  "external_processing_denied",
  "result_verifier_unavailable",
  "contract_digest_mismatch",
  "duplicate_key",
  "hash_mismatch",
  "input_limit",
  "invalid_path",
  "source_withdrawn",
  "unsupported_version",
  "noncanonical_json",
  "not_daily_baseline",
  "invalid_utf8",
]);
export function bridgeCliError(error: unknown): string {
  const code =
    (error as { code?: unknown } | null)?.code ?? (error instanceof Error ? error.message : "");
  return typeof code === "string" && ERROR_CODES.has(code) ? code : "operation_failed";
}
export async function runBridgeCli(
  args: string[],
  output: { write(line: string): void; error(line: string): void } = {
    write: console.log,
    error: console.error,
  },
): Promise<number> {
  try {
    const input = parseBridgeArguments(args);
    if (input.command === "demo") {
      const runtime = await startBridgeDemo(input);
      const shutdown = async () => {
        process.off("SIGTERM", shutdown);
        process.off("SIGINT", shutdown);
        try {
          await runtime.shutdown();
        } catch (error) {
          output.error(JSON.stringify({ ok: false, error: bridgeCliError(error) }));
          process.exitCode = 1;
        }
      };
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
      output.write(
        JSON.stringify({
          ok: true,
          command: "demo",
          url: runtime.url,
          material_mode: "fixture",
          actor_binding: marker.actor_binding,
          evaluation_period_id: DEMO_PERIOD,
          external_processing: "deny",
          budget_micros: 0,
          import_status: runtime.receipt.status,
          candidate_id: runtime.candidate.candidate_id,
          candidate_review_status: runtime.candidate.review_status,
          notice:
            "本机合成工程验收；未自动接受候选；无外部模型调用。Ctrl+C停止，原运行目录可复用。",
        }),
      );
      return 0;
    }
    if (input.command === "verify-source") {
      const result = await verifySourcePackDirectory(input.pack, {
        trustedConfig: configAt(input.config),
        scope: { user_id: input.owner, workspace_id: input.workspace },
        purpose: "local_brain_processing",
        recipient: "brain-local",
      });
      output.write(
        JSON.stringify({
          ok: true,
          command: input.command,
          status: result.status,
          pack_id: result.manifest.pack_id,
          payload_digest: result.payload_digest,
          source_ref: result.source_ref,
          content_status: result.content_status,
          history_completeness: result.history_completeness,
        }),
      );
      return 0;
    }
    // Kept behind the command boundary: normal demo startup never reads result packs.
    const verifierModule = "../pa-bridge/result-pack.ts";
    const verifier = (await import(verifierModule)) as typeof import("../pa-bridge/result-pack.ts");
    if (!verifier.verifyResultPackDirectory) fail("result_verifier_unavailable");
    const result = await verifier.verifyResultPackDirectory(input.pack);
    output.write(
      JSON.stringify({
        ok: true,
        command: input.command,
        payload_digest: result.manifest.payload_digest,
        pack_id: result.manifest.pack_id,
        review_status: result.result.review_status,
      }),
    );
    return 0;
  } catch (error) {
    output.error(JSON.stringify({ ok: false, error: bridgeCliError(error) }));
    return 1;
  }
}
if (import.meta.main) process.exitCode = await runBridgeCli(process.argv.slice(2));
