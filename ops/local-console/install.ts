import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import pins from "../../config/local-curator-package.json";
import type { ImaInboxConfig } from "../../src/local-console/inbox-types.ts";
import { type RuntimeConfig, readRuntimeConfig } from "../../src/local-console/runtime.ts";
import { APP_FILES, buildApp } from "./app.ts";
import {
  bytes,
  copyPrivateExecutable,
  directory,
  expectedDirectories,
  hashRegularFile,
  inspect,
  inventory,
  normal,
  privatePath,
  regular,
  removeTree,
  renameFrozenDirectory,
  replaceFile,
  write,
} from "./files.ts";
import { LABEL, launcher, plist, URL } from "./generated.ts";
import {
  copyRelease,
  validateInstalledDependencyRelease,
  validateRelease,
  verifyFrozen,
} from "./release.ts";

export interface Destination {
  home?: string;
  base?: string;
  fixture?: boolean;
  launchctl?: string;
  plutil?: string;
  python: string;
  open?: string;
  independentBackupRoot?: string;
}
export interface InstallOptions extends Destination {
  release: string;
  releaseId: string;
  bun: string;
  claude: string;
  claudeVersion: string;
  imaInbox?: ImaInboxConfig;
  /** Single-writer handoff to the cloud (migration M6): drop ima_inbox; other config bytes unchanged. */
  retireImaInbox?: boolean;
}
function inboxOption(value: ImaInboxConfig | undefined): ImaInboxConfig | undefined {
  if (value === undefined) return undefined;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join() !== "captured_after,interval_seconds,root" ||
    typeof value.root !== "string" ||
    typeof value.captured_after !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.captured_after) ||
    !Number.isFinite(Date.parse(value.captured_after)) ||
    new Date(value.captured_after).toISOString() !== value.captured_after ||
    !Number.isSafeInteger(value.interval_seconds) ||
    value.interval_seconds < 60 ||
    value.interval_seconds > 3600
  )
    throw new Error("invalid_ima_inbox");
  normal(value.root);
  return { ...value };
}
function context(o: Destination) {
  if (process.platform !== "darwin") throw new Error("macos_required");
  const uid = process.getuid?.();
  if (!uid || uid !== process.geteuid?.()) throw new Error("wrong_user");
  const home = o.home ?? homedir();
  normal(home);
  const base = o.base ?? `${home}/Library/Application Support/OSBORN Brain/local-v0`;
  normal(base);
  if (o.independentBackupRoot) normal(o.independentBackupRoot);
  const homeInfo = inspect(home);
  if (!homeInfo?.isDirectory() || homeInfo.uid !== uid || homeInfo.mode & 0o022)
    throw new Error("unsafe_home");
  // Fixture override never targets the real home or system launchctl/open.
  if (
    o.fixture &&
    (!home.startsWith("/private/tmp/") ||
      home === homedir() ||
      !o.launchctl?.startsWith("/private/tmp/"))
  )
    throw new Error("unsafe_fixture");
  const launchctl = o.launchctl ?? "/bin/launchctl",
    plutil = o.plutil ?? "/usr/bin/plutil",
    open = o.open ?? "/usr/bin/open";
  for (const p of [base, launchctl, plutil, open, o.python]) normal(p);
  for (const p of [launchctl, plutil, open, o.python]) executable(p);
  const agentDir = `${home}/Library/LaunchAgents`,
    apps = `${home}/Applications`;
  const agent = `${agentDir}/${LABEL}.plist`,
    app = `${apps}/OSBORN Brain.app`;
  // Existing standard user containers may be 0755, but must not be writable by others.
  for (const p of [agentDir, apps]) {
    const s = inspect(p, true);
    if (s && (!s.isDirectory() || s.uid !== uid || s.mode & 0o022))
      throw new Error("unsafe_destination");
  }
  privatePath(base, true, true);
  if (o.independentBackupRoot) privatePath(o.independentBackupRoot, true);
  if (
    base === home ||
    home.startsWith(`${base}/`) ||
    [agentDir, apps].some(
      (p) => base === p || base.startsWith(`${p}/`) || p.startsWith(`${base}/`),
    ) ||
    (o.independentBackupRoot !== undefined &&
      (base === o.independentBackupRoot ||
        base.startsWith(`${o.independentBackupRoot}/`) ||
        o.independentBackupRoot.startsWith(`${base}/`)))
  )
    throw new Error("path_overlap");
  return {
    uid,
    home,
    base,
    launchctl,
    plutil,
    open,
    independentBackupRoot: o.independentBackupRoot,
    python: o.python,
    agentDir,
    apps,
    agent,
    app,
    target: `gui/${uid}/${LABEL}`,
    domain: `gui/${uid}`,
  };
}
type Context = ReturnType<typeof context>;
function executable(file: string) {
  // Homebrew is commonly rooted in a current-user-owned 0775 directory. These
  // paths are explicit operator inputs and are version-checked below. Keep the
  // stricter ancestor rule for every installation/data/release destination.
  const s = inspect(file, false, true);
  if (!s?.isFile() || s.mode & 0o022) throw new Error("unsafe_file");
  if (!(s.mode & 0o111)) throw new Error("dependency_unavailable");
}
function run(file: string, args: string[], timeout = 30_000) {
  return spawnSync(file, args, {
    shell: false,
    cwd: "/",
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C", PYTHONDONTWRITEBYTECODE: "1" },
  });
}
function requireSuccess(file: string, args: string[], error: string, timeout?: number) {
  const result = run(file, args, timeout);
  if (result.error || result.status !== 0) throw new Error(error);
  return result.stdout;
}
function version(file: string, prefix: string) {
  executable(file);
  const r = run(file, ["--version"], 5000);
  if (r.error || r.status !== 0 || r.stderr.trim() || !r.stdout.trim().startsWith(prefix))
    throw new Error("dependency_version");
  return r.stdout.trim().slice(prefix.length);
}
function containers(c: Context) {
  for (const p of [c.agentDir, c.apps]) {
    if (!inspect(p, true)) {
      const parent = path.dirname(p);
      if (!inspect(parent, true)) directory(parent);
      mkdirSync(p, { mode: 0o700 });
    }
  }
}
const dataNames = [
  "sources",
  "artifacts",
  "receipts",
  "logs",
  "config",
  "backups",
  "provider-work",
  "curator-work",
];
const backupConfig = JSON.stringify({ schema_version: 1, port: 43127, concurrency: 1 });
function ownership(c: Context) {
  return JSON.stringify({
    schema_version: 1,
    uid: c.uid,
    home: c.home,
    base: c.base,
    label: LABEL,
  });
}
function checkOwned(c: Context) {
  const state = `${c.base}/install-owner.json`;
  const owned = privatePath(state, false, true);
  if (owned && bytes(state).toString() !== ownership(c))
    throw new Error("installation_owner_mismatch");
  for (const p of [c.agent, `${c.base}/bin/brain-local`, `${c.base}/current-release`]) {
    if (inspect(p, true)) {
      privatePath(p, false);
      if (!owned) throw new Error("unmanaged_destination");
    }
  }
  if (!owned && inspect(`${c.base}/data`, true)) throw new Error("unmanaged_destination");
  if (inspect(c.app, true)) {
    privatePath(c.app, true);
    if (!owned) throw new Error("unmanaged_destination");
    const allowed = APP_FILES;
    const dirs: string[] = [];
    const files = inventory(c.app, false, dirs);
    if (
      files.some((p) => !allowed.includes(p)) ||
      dirs.some((p) => !expectedDirectories(allowed).includes(p))
    )
      throw new Error("unmanaged_app_content");
    for (const p of files) privatePath(`${c.app}/${p}`, false);
    for (const p of dirs) privatePath(`${c.app}/${p}`, true);
  }
  return !!owned;
}
// Darwin RENAME_SWAP exchanges nonempty directories atomically on the same filesystem.
// Python executes fixed code with argv paths, never eval or a shell command string.
const swapCode = `import ctypes, os, sys
lib=ctypes.CDLL(None,use_errno=True)
f=lib.renameatx_np
f.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint]
f.restype=ctypes.c_int
if f(-2,os.fsencode(sys.argv[1]),-2,os.fsencode(sys.argv[2]),2):
 raise OSError(ctypes.get_errno(),'atomic app exchange failed')
`;
function exchange(c: Context, a: string, b: string) {
  requireSuccess(c.python, ["-I", "-B", "-c", swapCode, a, b], "atomic_replace_failed");
}
function loaded(c: Context) {
  const r = run(c.launchctl, ["print", c.target]);
  if (r.error || (r.status !== 0 && r.status !== 113)) throw new Error("service_inspection_failed");
  return r.status === 0;
}
function verifyRollbackDatabase(c: Context, previousPointer: string) {
  const id = previousPointer.trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("rollback_schema_unknown");
  const release = `${c.base}/releases/${id}`;
  const { manifest } = validateInstalledDependencyRelease(release, id);
  verifyFrozen(release);
  // The previous closure understands v1-v3. Inbox modules first shipped with v4;
  // the immutable inventory validator accepts only a complete old or new closure.
  const maximum = Object.hasOwn(manifest.files, "src/local-console/inbox-types.ts") ? 4 : 3;
  const file = `${c.base}/data/brain.sqlite`;
  const exists = !!privatePath(file, false, true);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (privatePath(`${file}${suffix}`, false, true) && !exists)
      throw new Error("rollback_schema_unknown");
  }
  if (!exists) return; // No business database was created or migrated.
  const db = new Database(file, { readonly: true });
  try {
    const application = db.query<{ application_id: number }, []>("PRAGMA application_id").get();
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
    if (
      application?.application_id !== 1329744972 ||
      !version ||
      ![1, 2, 3, 4].includes(version.user_version) ||
      version.user_version > maximum
    )
      throw new Error("rollback_schema_incompatible");
  } finally {
    db.close();
  }
}
async function bootout(c: Context, accepted?: () => void) {
  const before = run(c.launchctl, ["print", c.target]);
  if (before.error || before.status !== 0) throw new Error("service_inspection_failed");
  const match = before.stdout?.match(/^\s*pid = (\d+)\s*$/m);
  const pid = match ? Number(match[1]) : undefined;
  requireSuccess(c.launchctl, ["bootout", c.target], "service_bootout_failed", 310_000);
  accepted?.();
  const deadline = Date.now() + 310_000;
  for (;;) {
    let alive = false;
    if (pid !== undefined && Number.isSafeInteger(pid) && pid > 1) {
      try {
        // Read-only liveness probe: never signal/kill an observed PID. A reused PID
        // makes the update wait/fail conservatively rather than guessing it is gone.
        process.kill(pid, 0);
        alive = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH")
          throw new Error("service_liveness_unknown");
      }
    }
    if (!loaded(c) && !alive) return;
    if (Date.now() >= deadline) throw new Error("service_stop_timeout");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
async function bootstrap(c: Context) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = run(c.launchctl, ["bootstrap", c.domain, c.agent]);
    if (!result.error && result.status === 0) return;
    // launchd can still be removing an exited job after bootout succeeds. Retry
    // only that bounded OS error with no loaded target; other failures roll back.
    if (result.error || result.status !== 5 || attempt === 4 || loaded(c))
      throw new Error("service_bootstrap_failed");
    await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
  }
}
function runtimeCheck(release: string, bun: string, config: string) {
  const result = run(
    bun,
    ["--no-env-file", `${release}/src/cli/brain-local-runtime.ts`, "check", "--config", config],
    30_000,
  );
  if (result.error || result.status !== 0 || result.stderr.trim())
    throw new Error("runtime_check_failed");
  try {
    const r = JSON.parse(result.stdout);
    if (
      r.ok !== true ||
      r.command !== "check" ||
      r.composition !== "verified" ||
      r.dependencies !== "verified" ||
      r.url !== URL ||
      r.model_work !== "not_started"
    )
      throw new Error();
    return r as { ok: true; composition: "verified"; dependencies: "verified" };
  } catch {
    throw new Error("runtime_check_failed");
  }
}
export async function install(o: InstallOptions) {
  const requestedInbox = inboxOption(o.imaInbox);
  if (o.retireImaInbox !== undefined && o.retireImaInbox !== true)
    throw new Error("invalid_arguments");
  if (o.retireImaInbox && requestedInbox) throw new Error("invalid_arguments");
  const c = context(o);
  normal(o.release);
  validateRelease(o.release, o.releaseId);
  for (const binary of [o.bun, o.claude, c.python, c.launchctl, c.plutil, c.open]) {
    executable(binary);
    if (
      binary.startsWith(`${o.release}/`) ||
      binary.startsWith(`${c.base}/`) ||
      binary.startsWith(`${path.resolve(import.meta.dir, "../..")}/`)
    )
      throw new Error("dependency_path_overlap");
  }
  if (
    version(o.bun, "") !== "1.3.13" ||
    version(o.claude, "") !== `${o.claudeVersion} (Claude Code)` ||
    !/^\d+\.\d+\.\d+$/.test(o.claudeVersion)
  )
    throw new Error("dependency_version");
  const py = version(c.python, "Python ");
  const [major, minor] = py.split(".").map(Number);
  if (!/^3\.\d+\.\d+$/.test(py) || major !== 3 || (minor ?? 0) < 9)
    throw new Error("dependency_version");
  directory(c.base);
  const lock = `${c.base}/.installer-lock`;
  mkdirSync(lock, { mode: 0o700 }); // exclusive: concurrent installation/uninstallation fails closed
  let stage = "",
    appStage = "",
    configStage = "",
    nextConfig: string | undefined,
    dependencyStage = "",
    createdDependency = "",
    createdRelease = "",
    createdData = false,
    createdInbox = false,
    serviceMayHaveStarted = false,
    complete = false,
    recoveryRequired = false;
  try {
    const owned = checkOwned(c);
    directory(`${c.base}/releases`);
    directory(`${c.base}/bin`);
    directory(`${c.base}/dependencies`);
    const claudeIdentity = hashRegularFile(o.claude, true);
    const installedClaude = `${c.base}/dependencies/claude-${o.claudeVersion}-${claudeIdentity.sha256.slice(0, 16)}`;
    if (inspect(installedClaude, true)) {
      const installedIdentity = hashRegularFile(installedClaude);
      if (
        installedIdentity.sha256 !== claudeIdentity.sha256 ||
        installedIdentity.size !== claudeIdentity.size ||
        regular(installedClaude).nlink !== 1
      )
        throw new Error("dependency_version");
    } else {
      dependencyStage = `${installedClaude}.stage-${crypto.randomUUID()}`;
      copyPrivateExecutable(o.claude, dependencyStage);
      renameSync(dependencyStage, installedClaude);
      dependencyStage = "";
      createdDependency = installedClaude;
    }
    const release = `${c.base}/releases/${o.releaseId}`;
    if (inspect(release, true)) {
      validateRelease(release, o.releaseId);
      verifyFrozen(release);
    } else {
      stage = mkdtempSync(`${c.base}/releases/.stage-`);
      copyRelease(o.release, stage, o.releaseId);
      renameFrozenDirectory(stage, release);
      createdRelease = release;
      stage = "";
    }
    const data = `${c.base}/data`;
    const configFile = `${data}/config/runtime.json`;
    const wanted: RuntimeConfig = {
      schema_version: 1,
      service: { label: LABEL, uid: c.uid, port: 43127 },
      runtime_root: data,
      source_roots: [`${c.base}/inbox`],
      ...(requestedInbox ? { ima_inbox: requestedInbox } : {}),
      ...(c.independentBackupRoot ? { independent_backup_root: c.independentBackupRoot } : {}),
      dependencies: {
        bun: { path: o.bun, version: "1.3.13" },
        claude: { path: installedClaude, version: o.claudeVersion },
        python: { path: c.python, version: py },
        curator: {
          package_root: `${release}/curator`,
          release_manifest: `${release}/curator-release/release.json`,
          version: pins.version,
          release_digest: pins.release_digest,
        },
      },
    };
    if (owned) {
      // Validate the complete existing layout before creating or repairing anything in data.
      if (((privatePath(configFile, false)?.mode ?? 0) & 0o777) !== 0o600)
        throw new Error("unsafe_private_path");
      const old = await readRuntimeConfig(configFile);
      if (requestedInbox && old.ima_inbox && !isDeepStrictEqual(requestedInbox, old.ima_inbox))
        throw new Error("incompatible_config");
      if (
        c.independentBackupRoot !== undefined &&
        old.independent_backup_root !== c.independentBackupRoot
      )
        throw new Error("incompatible_config");
      const { ima_inbox: _requested, ...withoutInbox } = wanted;
      const expected = {
        ...withoutInbox,
        dependencies: { ...wanted.dependencies, curator: old.dependencies.curator },
        ...(old.ima_inbox ? { ima_inbox: old.ima_inbox } : {}),
        ...(old.independent_backup_root
          ? { independent_backup_root: old.independent_backup_root }
          : {}),
      };
      // Same-schema updates retain the exact config bytes and the identical pinned Curator.
      if (!isDeepStrictEqual(old, expected)) throw new Error("incompatible_config");
      if (requestedInbox && !old.ima_inbox) {
        nextConfig = JSON.stringify({ ...old, ima_inbox: requestedInbox });
        configStage = `${c.base}/.runtime-config-stage-${crypto.randomUUID()}.json`;
        write(configStage, nextConfig);
      }
      if (o.retireImaInbox && old.ima_inbox) {
        // Like enablement, the change is applied only after stop and rolls back with the release.
        const { ima_inbox: _retired, ...retired } = old;
        nextConfig = JSON.stringify(retired);
        configStage = `${c.base}/.runtime-config-stage-${crypto.randomUUID()}.json`;
        write(configStage, nextConfig);
      }
      const oldRelease = path.dirname(old.dependencies.curator.package_root);
      if (
        path.dirname(oldRelease) !== `${c.base}/releases` ||
        old.dependencies.curator.package_root !== `${oldRelease}/curator` ||
        old.dependencies.curator.release_manifest !== `${oldRelease}/curator-release/release.json`
      )
        throw new Error("incompatible_config");
      validateInstalledDependencyRelease(oldRelease, path.basename(oldRelease));
      verifyFrozen(oldRelease);
      privatePath(`${c.base}/inbox`, true);
    } else {
      stage = mkdtempSync(`${c.base}/.data-stage-`);
      for (const name of dataNames) directory(`${stage}/${name}`);
      write(`${stage}/config/local-console.json`, backupConfig);
      write(`${stage}/config/runtime.json`, JSON.stringify(wanted));
      renameSync(stage, data);
      stage = "";
      createdData = true;
      if (!inspect(`${c.base}/inbox`, true)) {
        stage = mkdtempSync(`${c.base}/.inbox-stage-`);
        renameSync(stage, `${c.base}/inbox`);
        stage = "";
        createdInbox = true;
      } else privatePath(`${c.base}/inbox`, true);
    }
    const report = runtimeCheck(release, o.bun, configStage || configFile);
    validateRelease(release, o.releaseId);
    verifyFrozen(release);
    containers(c);
    appStage = mkdtempSync(`${c.apps}/.osborn-app-stage-`);
    renameSync(appStage, `${appStage}.app`);
    appStage = `${appStage}.app`;
    buildApp(appStage, c.uid, c.launchctl, c.open, c.agent, o.fixture ? null : "/usr/bin/curl");
    stage ||= mkdtempSync(`${c.base}/releases/.stage-`);
    const stagedPlist = `${stage}/agent.plist`;
    write(stagedPlist, plist(c.base));
    requireSuccess(c.plutil, ["-lint", stagedPlist], "plist_validation_failed");
    requireSuccess(c.plutil, ["-lint", `${appStage}/Contents/Info.plist`], "app_validation_failed");
    const files = [
      c.agent,
      `${c.base}/bin/brain-local`,
      `${c.base}/current-release`,
      `${c.base}/install-owner.json`,
      configFile,
    ];
    const values = [
      plist(c.base),
      launcher(c.base, o.bun),
      `${o.releaseId}\n`,
      ownership(c),
      nextConfig ?? bytes(configFile).toString(),
    ];
    const previous = files.map((file) => {
      privatePath(file, false, true);
      return inspect(file, true) ? bytes(file).toString() : undefined;
    });
    const hadApp = !!inspect(c.app, true),
      wasLoaded = loaded(c);
    if (!owned && wasLoaded) throw new Error("unmanaged_service");
    const restart =
      previous[0] !== values[0] ||
      previous[1] !== values[1] ||
      previous[2] !== values[2] ||
      previous[4] !== values[4];
    let swapped = false,
      stopAccepted = false,
      stopped = false,
      activationAttempted = false;
    try {
      // Stop the old job while its pointer and launcher still name the old release.
      if (wasLoaded && restart) {
        await bootout(c, () => {
          stopAccepted = true;
        });
        stopped = true;
      }
      if (hadApp) exchange(c, appStage, c.app);
      else renameSync(appStage, c.app);
      swapped = true;
      for (const [i, file] of files.entries()) {
        const value = values[i];
        if (value === undefined) throw new Error("generated_file_missing");
        const mode = i === 1 ? 0o700 : 0o600;
        if (previous[i] !== value || ((inspect(file, true)?.mode ?? 0) & 0o777) !== mode)
          replaceFile(file, value, mode);
      }
      // Activation begins only after every artifact and the copied runtime check passed.
      if (!wasLoaded || restart) {
        activationAttempted = true;
        serviceMayHaveStarted = true;
        await bootstrap(c);
      }
    } catch (error) {
      if (stopAccepted && !stopped) {
        recoveryRequired = true;
        throw new Error("activation_failed_recovery_required");
      }
      if (!stopped && !swapped && !activationAttempted) throw error;
      let recoveryFailed = false;
      if (activationAttempted) {
        try {
          if (loaded(c)) await bootout(c);
        } catch {
          // The new worker may still own data. Keep its current pointer/App and
          // the prior App staging copy; never start an old worker beside it.
          recoveryRequired = true;
          throw new Error("activation_failed_recovery_required");
        }
        try {
          // A new worker can migrate data before bootstrap reports failure. Inspect
          // only after it has stopped and before changing any pointer/config/App.
          // Recovery uses a verified backup in a new directory, never an in-place
          // downgrade or an old worker pointed at a newer database.
          if (previous[2] !== undefined) verifyRollbackDatabase(c, previous[2]);
        } catch {
          recoveryRequired = true;
          throw new Error("activation_failed_recovery_required");
        }
      }
      for (let i = files.length - 1; i >= 0; i--) {
        try {
          const file = files[i];
          if (!file) throw new Error("generated_file_missing");
          const old = previous[i];
          if (old === undefined) {
            // A first bootstrap may have started the service before returning failure.
            // Retain ownership of its data so a retry can validate it without adopting
            // arbitrary preexisting data or discarding anything that process wrote.
            if (createdData && activationAttempted && file === `${c.base}/install-owner.json`)
              continue;
            if (inspect(file, true)) unlinkSync(file);
          } else replaceFile(file, old, i === 1 ? 0o700 : 0o600);
        } catch {
          recoveryFailed = true;
        }
      }
      if (swapped) {
        try {
          if (hadApp) exchange(c, appStage, c.app);
          else removeTree(c.app);
        } catch {
          recoveryFailed = true;
        }
      }
      if (stopped) {
        try {
          await bootstrap(c);
        } catch {
          recoveryFailed = true;
        }
      }
      if (recoveryFailed) {
        recoveryRequired = true;
        throw new Error("activation_failed_recovery_required");
      }
      throw error;
    }

    complete = true;
    return { ok: true, release_id: o.releaseId, runtime_check: report };
  } finally {
    // Never delete anything potentially referenced by an uncertain activation.
    if (!complete && !recoveryRequired && !serviceMayHaveStarted) {
      if (createdData) removeTree(`${c.base}/data`);
      if (createdInbox) rmdirSync(`${c.base}/inbox`);
      if (createdRelease) removeTree(createdRelease);
      if (createdDependency && inspect(createdDependency, true)) unlinkSync(createdDependency);
    }
    if (dependencyStage) removeTree(dependencyStage);
    if (configStage && inspect(configStage, true)) unlinkSync(configStage);
    if (stage) removeTree(stage);
    if (appStage && !recoveryRequired) removeTree(appStage);
    rmdirSync(lock);
  }
}
export async function uninstall(o: Destination) {
  const c = context(o);
  if (!inspect(c.base, true)) return { ok: true, preserved: true };
  const lock = `${c.base}/.installer-lock`;
  mkdirSync(lock, { mode: 0o700 });
  try {
    if (!checkOwned(c)) throw new Error("unmanaged_destination");
    if (loaded(c)) await bootout(c);
    for (const file of [c.agent, `${c.base}/bin/brain-local`])
      if (inspect(file, true)) unlinkSync(file);
    if (inspect(c.app, true)) removeTree(c.app);
    return { ok: true, preserved: true };
  } finally {
    rmdirSync(lock);
  }
}
