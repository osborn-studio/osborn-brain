import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { freeze, removeTree, renameFrozenDirectory } from "../../ops/local-console/files.ts";
import { install, uninstall } from "../../ops/local-console/install.ts";
import { buildRelease, validateRelease, verifyFrozen } from "../../ops/local-console/release.ts";
import {
  CURATOR_FIXTURE_MANIFEST,
  CURATOR_FIXTURE_ROOT,
  fixturePython,
} from "../fixtures/curator-package.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeTree(root);
});
const repository = realpathSync(path.join(import.meta.dir, "../.."));
test("frozen directory publication preserves permissions and never adopts an existing target", () => {
  const root = mkdtempSync("/private/tmp/osborn-freeze-publish-");
  roots.push(root);
  const stage = `${root}/stage`;
  const destination = `${root}/destination`;
  mkdirSync(stage, { mode: 0o700 });
  writeFileSync(`${stage}/source.txt`, "unchanged", { mode: 0o600 });
  freeze(stage);
  mkdirSync(destination, { mode: 0o700 });
  writeFileSync(`${destination}/owned.txt`, "existing", { mode: 0o600 });
  expect(() => renameFrozenDirectory(stage, destination)).toThrow("destination_exists");
  verifyFrozen(stage);
  expect(readFileSync(`${destination}/owned.txt`, "utf8")).toBe("existing");
  renameFrozenDirectory(stage, `${root}/published`);
  expect(existsSync(stage)).toBe(false);
  verifyFrozen(`${root}/published`);
  expect(readFileSync(`${root}/published/source.txt`, "utf8")).toBe("unchanged");
});
function fixture() {
  const root = mkdtempSync("/private/tmp/osborn-install-");
  roots.push(root);
  const home = `${root}/home`;
  mkdirSync(home, { mode: 0o700 });
  const log = `${root}/commands.jsonl`;
  const launchctl = `${root}/launchctl`;
  writeFileSync(
    launchctl,
    `#!${process.execPath}
import {appendFileSync,existsSync,readFileSync,writeFileSync,unlinkSync} from 'node:fs';
const root=${JSON.stringify(root)},a=process.argv.slice(2);
appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+'\\n');
if(a[0]==='print' && existsSync(root+'/fail-next-print')) {
  unlinkSync(root+'/fail-next-print');process.exit(9);
}
if(a[0]==='print' && existsSync(root+'/fail-print-after')) {
  const remaining=Number(readFileSync(root+'/fail-print-after','utf8'));
  if(remaining===0) {unlinkSync(root+'/fail-print-after');process.exit(9);}
  writeFileSync(root+'/fail-print-after',String(remaining-1));
}
if(a[0]==='bootout' && existsSync(root+'/fail-inspection-after-stop')) {
  unlinkSync(root+'/fail-inspection-after-stop');writeFileSync(root+'/fail-next-print','');
}
if(a[0]==='bootout' && existsSync(root+'/fail-rollback-bootout') &&
   existsSync(root+'/loaded') && readFileSync(root+'/loaded','utf8')==='partial') process.exit(9);
const stopping=root+'/stopping-print-count',snapshot=root+'/stopping-snapshot';
const pointer=root+'/home/Library/Application Support/OSBORN Brain/local-v0/current-release';
if(existsSync(stopping) && existsSync(snapshot)) {
  for(const [file,expected] of Object.entries(JSON.parse(readFileSync(snapshot,'utf8')))) {
    if(!existsSync(file) || readFileSync(file,'utf8')!==expected)
      appendFileSync(root+'/unsafe-transition',JSON.stringify({command:a,file})+'\\n');
  }
}
if(a[0]==='print' && existsSync(stopping)) {
  const remaining=Number(readFileSync(stopping,'utf8'));
  if(remaining>0) {writeFileSync(stopping,String(remaining-1));console.log('state = waiting');process.exit(0);}
  unlinkSync(stopping);if(existsSync(root+'/loaded')) unlinkSync(root+'/loaded');process.exit(113);
}
if(a[0]==='bootout' && existsSync(root+'/deferred-bootout')) {
  unlinkSync(root+'/deferred-bootout');writeFileSync(stopping,'3');process.exit(0);
}
if(a[0]==='bootout' && existsSync(stopping)) process.exit(0);
if(a[0]==='bootstrap' && existsSync(stopping)) {
  appendFileSync(root+'/unsafe-transition','bootstrap before old job unloaded\\n');
  console.error('Bootstrap failed: 5: Input/output error');process.exit(5);
}
if(a[0]==='bootstrap' && existsSync(root+'/transient-bootstrap')) {
  const transient=JSON.parse(readFileSync(root+'/transient-bootstrap','utf8'));
  if(!transient.release_id || readFileSync(pointer,'utf8').trim()===transient.release_id) {
    if(transient.remaining>0) {
      transient.remaining--;writeFileSync(root+'/transient-bootstrap',JSON.stringify(transient));
      console.error('Bootstrap failed: 5: Input/output error');process.exit(5);
    }
    unlinkSync(root+'/transient-bootstrap');
  }
}
if(a[0]==='print') {if(existsSync(root+'/running')) console.log('state = running'); else if(existsSync(root+'/loaded')) console.log('state = waiting'); else process.exit(113);}
if(a[0]==='bootout') {if(existsSync(root+'/fail-bootout')) process.exit(9); if(existsSync(root+'/loaded')) unlinkSync(root+'/loaded');}
if(a[0]==='bootstrap') {if(existsSync(root+'/fail-bootstrap')) {unlinkSync(root+'/fail-bootstrap');process.exit(9);} if(existsSync(root+'/partial-bootstrap')) {unlinkSync(root+'/partial-bootstrap');writeFileSync(root+'/loaded','partial');process.exit(9);} if(existsSync(root+'/loaded')) process.exit(10); writeFileSync(root+'/loaded','');}
`,
    { mode: 0o700 },
  );
  const claude = `${root}/claude`;
  writeFileSync(
    claude,
    '#!/bin/sh\n[ "$1" = "--version" ] || exit 99\nprintf "2.1.0 (Claude Code)\\n"\n',
    { mode: 0o700 },
  );
  const python = `${root}/python`;
  writeFileSync(python, `#!/bin/sh\nexec '${fixturePython()}' "$@"\n`, {
    mode: 0o700,
  });
  const bun = `${root}/bun`;
  copyFileSync(realpathSync(process.execPath), bun);
  chmodSync(bun, 0o700);
  const options = {
    home,
    bun,
    claude,
    claudeVersion: "2.1.0",
    python,
    launchctl,
    plutil: "/usr/bin/plutil",
    fixture: true as const,
  };
  return {
    root,
    home,
    log,
    options,
    base: `${home}/Library/Application Support/OSBORN Brain/local-v0`,
  };
}
function build(f: ReturnType<typeof fixture>) {
  return buildRelease({
    source: repository,
    destination: `${f.root}/payload`,
    curatorPackage: CURATOR_FIXTURE_ROOT,
    curatorManifest: CURATOR_FIXTURE_MANIFEST,
  });
}
test("installer release includes the complete IMA inbox module closure", async () => {
  const { PRODUCT_FILES } = await import("../../ops/local-console/release.ts");
  for (const name of ["ima-source", "ima-inbox", "inbox-types"])
    expect(PRODUCT_FILES).toContain(`src/local-console/${name}.ts`);
});

test("installer release includes the persistent daily reading module closure", async () => {
  const { PRODUCT_FILES } = await import("../../ops/local-console/release.ts");
  for (const name of ["reading-plan", "reading-types"])
    expect(PRODUCT_FILES).toContain(`src/local-console/${name}.ts`);
});

async function precedingRelease(
  f: ReturnType<typeof fixture>,
  release: Awaited<ReturnType<typeof build>>,
  removedModules = ["ima-source", "ima-inbox", "inbox-types"],
) {
  const { inventory, sha } = await import("../../ops/local-console/files.ts");
  const legacy = `${f.root}/legacy`;
  const manifest = JSON.parse(readFileSync(`${release.root}/release-manifest.json`, "utf8")) as {
    files: Record<string, string>;
  };
  const removed = removedModules.map((name) =>
    name.startsWith("src/") ? name : `src/local-console/${name}.ts`,
  );
  for (const key of inventory(release.root)) {
    if (removed.includes(key) || key === "release-manifest.json") continue;
    mkdirSync(path.dirname(`${legacy}/${key}`), { recursive: true, mode: 0o700 });
    writeFileSync(`${legacy}/${key}`, readFileSync(`${release.root}/${key}`), { mode: 0o600 });
  }
  for (const key of removed) delete manifest.files[key];
  const serialized = JSON.stringify(manifest);
  const id = sha(serialized);
  writeFileSync(`${legacy}/release-manifest.json`, serialized, { mode: 0o600 });
  freeze(legacy);
  const installedLegacy = `${f.base}/releases/${id}`;
  renameFrozenDirectory(legacy, installedLegacy);
  return { root: installedLegacy, id };
}

test("pre-reading dependency closure remains valid but incomplete reading closures cannot activate", async () => {
  const f = fixture();
  const release = await build(f);
  const { validateInstalledDependencyRelease } = await import("../../ops/local-console/release.ts");
  const previous = await precedingRelease(f, release, ["reading-plan", "reading-types"]);
  expect(validateInstalledDependencyRelease(previous.root, previous.id).id).toBe(previous.id);
  expect(() => validateRelease(previous.root, previous.id)).toThrow("release_inventory_mismatch");
  const partial = await precedingRelease(f, release, ["reading-plan"]);
  expect(() => validateInstalledDependencyRelease(partial.root, partial.id)).toThrow(
    "release_inventory_mismatch",
  );
}, 30_000);

test("a pre-article-search release remains a valid pinned Curator dependency but cannot activate", async () => {
  // Every release built before article search lacks src/local-console/article-search.ts. Without this
  // exception no existing install can upgrade: the installer re-validates the Curator-holding release.
  const f = fixture();
  const release = await build(f);
  const { validateInstalledDependencyRelease } = await import("../../ops/local-console/release.ts");
  const previous = await precedingRelease(f, release, ["article-search"]);
  expect(validateInstalledDependencyRelease(previous.root, previous.id).id).toBe(previous.id);
  expect(() => validateRelease(previous.root, previous.id)).toThrow("release_inventory_mismatch");
}, 30_000);

test("historical provider closures remain usable only as pinned Curator dependencies", async () => {
  const f = fixture();
  const release = await build(f);
  const { validateInstalledDependencyRelease } = await import("../../ops/local-console/release.ts");
  for (const removed of [["deepseek-provider", "deepseek-egress"], ["deepseek-egress"]]) {
    const previous = await precedingRelease(f, release, removed);
    expect(validateInstalledDependencyRelease(previous.root, previous.id).id).toBe(previous.id);
    expect(() => validateRelease(previous.root, previous.id)).toThrow("release_inventory_mismatch");
  }
  const invalid = await precedingRelease(f, release, ["deepseek-provider"]);
  expect(() => validateInstalledDependencyRelease(invalid.root, invalid.id)).toThrow(
    "release_inventory_mismatch",
  );
}, 30_000);

test("a complete pre-inbox release can remain a frozen Curator dependency but cannot be activated", async () => {
  const f = fixture();
  const release = await build(f);
  const options = { ...f.options, release: release.root, releaseId: release.id };
  await install(options);
  const { root: installedLegacy, id } = await precedingRelease(f, release);
  const { validateInstalledDependencyRelease } = await import("../../ops/local-console/release.ts");
  expect(validateInstalledDependencyRelease(installedLegacy, id).id).toBe(id);
  expect(() => validateRelease(installedLegacy, id)).toThrow("release_inventory_mismatch");
  const configFile = `${f.base}/data/config/runtime.json`;
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.dependencies.curator.package_root = `${installedLegacy}/curator`;
  config.dependencies.curator.release_manifest = `${installedLegacy}/curator-release/release.json`;
  writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  await install(options);
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(release.id);
  expect(JSON.parse(readFileSync(configFile, "utf8")).dependencies.curator.package_root).toBe(
    `${installedLegacy}/curator`,
  );
  await expect(install({ ...f.options, release: installedLegacy, releaseId: id })).rejects.toThrow(
    "release_inventory_mismatch",
  );
}, 30_000);

for (const databaseState of ["v3", "v4", "unreadable"] as const)
  test(`failed activation with ${databaseState} database ${databaseState === "v3" ? "safely restores" : "cannot restore"} a pre-inbox active runtime`, async () => {
    const f = fixture();
    const release = await build(f);
    const options = { ...f.options, release: release.root, releaseId: release.id };
    await install(options);
    const previous = await precedingRelease(f, release);
    const pointer = `${f.base}/current-release`;
    const configFile = `${f.base}/data/config/runtime.json`;
    const oldConfig = JSON.parse(readFileSync(configFile, "utf8"));
    oldConfig.dependencies.curator.package_root = `${previous.root}/curator`;
    oldConfig.dependencies.curator.release_manifest = `${previous.root}/curator-release/release.json`;
    writeFileSync(configFile, JSON.stringify(oldConfig), { mode: 0o600 });
    writeFileSync(pointer, `${previous.id}\n`, { mode: 0o600 });
    const database = `${f.base}/data/brain.sqlite`;
    const initial = new Database(database);
    initial.run("PRAGMA application_id=1329744972; PRAGMA user_version=3");
    initial.close();
    chmodSync(database, 0o600);
    const priorImage = readFileSync(database);
    const backup = `${f.base}/data/backups/synthetic-prior-schema.sqlite`;
    writeFileSync(backup, priorImage, { mode: 0o600 });
    const app = `${f.home}/Applications/OSBORN Brain.app`;
    const oldAppInode = lstatSync(app).ino;
    const imaInbox = {
      root: `${f.root}/offline-ima`,
      captured_after: "2026-09-08T00:00:00.000Z",
      interval_seconds: 60,
    };
    const transition =
      databaseState === "unreadable"
        ? `writeFileSync(${JSON.stringify(database)},'unreadable migration state');`
        : `const {Database}=await import('bun:sqlite');const db=new Database(${JSON.stringify(database)});db.run('PRAGMA user_version=${databaseState === "v4" ? 4 : 3}');db.close();`;
    const fake = readFileSync(f.options.launchctl, "utf8");
    writeFileSync(
      f.options.launchctl,
      fake.replace(
        "writeFileSync(root+'/loaded','partial');",
        `writeFileSync(root+'/loaded','partial');${transition}`,
      ),
    );
    writeFileSync(`${f.root}/partial-bootstrap`, "once", { mode: 0o600 });
    writeFileSync(f.log, "");

    await expect(install({ ...options, imaInbox })).rejects.toThrow(
      databaseState === "v3" ? "service_bootstrap_failed" : "activation_failed_recovery_required",
    );
    const restored = databaseState === "v3";
    expect(readFileSync(pointer, "utf8").trim()).toBe(restored ? previous.id : release.id);
    expect(JSON.parse(readFileSync(configFile, "utf8")).ima_inbox).toEqual(
      restored ? undefined : imaInbox,
    );
    expect(lstatSync(app).ino === oldAppInode).toBe(restored);
    expect(
      readdirSync(`${f.home}/Applications`).some(
        (name) =>
          name.startsWith(".osborn-app-stage-") &&
          lstatSync(`${f.home}/Applications/${name}`).ino === oldAppInode,
      ),
    ).toBe(!restored);
    expect(existsSync(`${f.root}/loaded`)).toBe(restored);
    const commands = readFileSync(f.log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(commands.filter(([command]) => command === "bootstrap")).toHaveLength(restored ? 2 : 1);
    expect(commands.filter(([command]) => command === "bootout")).toHaveLength(2);
    expect(readFileSync(backup)).toEqual(priorImage);
    if (databaseState !== "unreadable") {
      const db = new Database(database, { readonly: true });
      try {
        expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: restored ? 3 : 4 });
      } finally {
        db.close();
      }
    } else expect(readFileSync(database, "utf8")).toBe("unreadable migration state");
  }, 30_000);

test("installer CLI accepts explicit IMA root and cutoff together and rejects incomplete groups", async () => {
  const { argumentsFor } = await import("../../ops/local-console/cli.ts");
  const flags = [
    "--ima-inbox-root",
    "/private/tmp/synthetic-ima",
    "--ima-captured-after",
    "2026-09-08T00:00:00.000Z",
  ];
  expect(argumentsFor(["install", ...flags]).values).toMatchObject({
    "ima-inbox-root": "/private/tmp/synthetic-ima",
    "ima-captured-after": "2026-09-08T00:00:00.000Z",
  });
  expect(
    argumentsFor(["install", ...flags, "--ima-interval-seconds", "60"]).values[
      "ima-interval-seconds"
    ],
  ).toBe("60");
  for (const args of [
    ["install", "--ima-inbox-root", "/private/tmp/synthetic-ima"],
    ["install", "--ima-captured-after", "2026-09-08T00:00:00.000Z"],
    ["install", "--ima-interval-seconds", "60"],
    ["install", ...flags, "--ima-interval-seconds", "0"],
    ["install", ...flags, "--ima-interval-seconds", "60.5"],
    ["uninstall", ...flags],
    ["install", "--retire-ima-inbox", "no"],
    ["install", ...flags, "--retire-ima-inbox", "yes"],
    ["uninstall", "--retire-ima-inbox", "yes"],
  ])
    expect(() => argumentsFor(args)).toThrow("invalid_arguments");
  expect(argumentsFor(["install", "--retire-ima-inbox", "yes"]).values["retire-ima-inbox"]).toBe(
    "yes",
  );
});

test("typed IMA settings reject malformed or unbounded values before installation writes", async () => {
  const f = fixture();
  const imaInbox = {
    root: `${f.root}/offline-ima`,
    captured_after: "2026-09-08T00:00:00.000Z",
    interval_seconds: 60,
  };
  for (const patch of [
    { captured_after: "2026-09-99T00:00:00.000Z" },
    { captured_after: "2026-09-08" },
    { interval_seconds: 59 },
    { interval_seconds: 3601 },
    { interval_seconds: 60.5 },
    { root: `${f.root}/../elsewhere` },
    { extra: "forbidden" },
  ]) {
    await expect(
      install({
        ...f.options,
        release: "/missing",
        releaseId: "0".repeat(64),
        imaInbox: { ...imaInbox, ...patch },
      }),
    ).rejects.toThrow("root" in patch ? "unsafe_path" : "invalid_ima_inbox");
  }
  expect(existsSync(f.base)).toBe(false);
  expect(existsSync(f.log)).toBe(false);
}, 30_000);

test("first install stores an optional offline IMA root and later installs preserve exact config bytes", async () => {
  const f = fixture();
  const release = await build(f);
  const imaInbox = {
    root: `${f.root}/offline-ima`,
    captured_after: "2026-09-08T00:00:00.000Z",
    interval_seconds: 60,
  };
  const options = { ...f.options, release: release.root, releaseId: release.id };
  await install({ ...options, imaInbox });
  const configFile = `${f.base}/data/config/runtime.json`;
  const original = readFileSync(configFile, "utf8");
  expect(JSON.parse(original)).toMatchObject({
    ima_inbox: imaInbox,
    source_roots: [`${f.base}/inbox`],
  });
  expect(existsSync(imaInbox.root)).toBe(false);
  await install(options);
  expect(readFileSync(configFile, "utf8")).toBe(original);
  await expect(
    install({ ...options, imaInbox: { ...imaInbox, root: `${f.root}/broader-root` } }),
  ).rejects.toThrow("incompatible_config");
  expect(readFileSync(configFile, "utf8")).toBe(original);
}, 30_000);

test("explicit first inbox enablement changes config only after stop and rolls it back with the release", async () => {
  const f = await pendingUpdateFixture();
  const configFile = `${f.base}/data/config/runtime.json`;
  const original = readFileSync(configFile, "utf8");
  const imaInbox = {
    root: `${f.root}/offline-ima`,
    captured_after: "2026-09-08T00:00:00.000Z",
    interval_seconds: 60,
  };
  writeFileSync(
    `${f.root}/stopping-snapshot`,
    JSON.stringify(
      Object.fromEntries(
        [configFile, `${f.base}/current-release`].map((file) => [file, readFileSync(file, "utf8")]),
      ),
    ),
    { mode: 0o600 },
  );
  writeFileSync(`${f.root}/deferred-bootout`, "once", { mode: 0o600 });
  writeFileSync(`${f.root}/fail-bootstrap`, "once", { mode: 0o600 });
  const options = { ...f.options, release: f.next.root, releaseId: f.next.id, imaInbox };
  await expect(install(options)).rejects.toThrow("service_bootstrap_failed");
  expect(existsSync(`${f.root}/unsafe-transition`)).toBe(false);
  expect(readFileSync(configFile, "utf8")).toBe(original);
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(f.first.id);
  expect(existsSync(`${f.root}/loaded`)).toBe(true);
  await install(options);
  expect(JSON.parse(readFileSync(configFile, "utf8")).ima_inbox).toEqual(imaInbox);
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(f.next.id);
}, 30_000);

test("retiring the IMA inbox removes only ima_inbox after stop, is idempotent and exclusive", async () => {
  const f = await pendingUpdateFixture();
  const configFile = `${f.base}/data/config/runtime.json`;
  const imaInbox = {
    root: `${f.root}/offline-ima`,
    captured_after: "2026-09-08T00:00:00.000Z",
    interval_seconds: 60,
  };
  const options = { ...f.options, release: f.next.root, releaseId: f.next.id };
  await install({ ...options, imaInbox });
  const enabled = JSON.parse(readFileSync(configFile, "utf8"));
  expect(enabled.ima_inbox).toEqual(imaInbox);
  await expect(install({ ...options, imaInbox, retireImaInbox: true })).rejects.toThrow(
    "invalid_arguments",
  );
  expect(JSON.parse(readFileSync(configFile, "utf8"))).toEqual(enabled);

  writeFileSync(`${f.root}/fail-bootstrap`, "once", { mode: 0o600 });
  await expect(install({ ...options, retireImaInbox: true })).rejects.toThrow(
    "service_bootstrap_failed",
  );
  expect(JSON.parse(readFileSync(configFile, "utf8"))).toEqual(enabled);

  await install({ ...options, retireImaInbox: true });
  const { ima_inbox: _removed, ...rest } = enabled;
  const retired = readFileSync(configFile, "utf8");
  expect(JSON.parse(retired)).toEqual(rest);
  await install({ ...options, retireImaInbox: true });
  expect(readFileSync(configFile, "utf8")).toBe(retired);
  await install(options);
  expect(readFileSync(configFile, "utf8")).toBe(retired);
}, 60_000);

test("installed App is a native macOS application and repeated opens preserve running work", async () => {
  const f = fixture();
  const open = `${f.root}/open`;
  writeFileSync(open, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${f.root}/opened'\n`, { mode: 0o700 });
  const release = await build(f);
  await install({ ...f.options, open, release: release.root, releaseId: release.id });
  const app = `${f.home}/Applications/OSBORN Brain.app`;
  const binary = readFileSync(`${app}/Contents/MacOS/OSBORN Brain`);
  expect(binary.subarray(0, 2).toString()).not.toBe("#!");
  expect(Bun.spawnSync(["/usr/bin/codesign", "--verify", "--strict", app]).exitCode).toBe(0);
  writeFileSync(`${f.root}/running`, "active work");
  writeFileSync(f.log, "");
  for (let i = 0; i < 2; i++) {
    const result = Bun.spawnSync([
      "/usr/bin/osascript",
      `${app}/Contents/Resources/Scripts/main.scpt`,
    ]);
    expect(result.exitCode).toBe(0);
  }
  expect(readFileSync(`${f.root}/opened`, "utf8").trim().split("\n")).toEqual([
    "http://127.0.0.1:43127/",
    "http://127.0.0.1:43127/",
  ]);
  expect(readFileSync(f.log, "utf8")).not.toMatch(/kickstart|bootout|bootstrap/);
  expect(readFileSync(`${f.root}/running`, "utf8")).toBe("active work");
  rmSync(`${f.root}/running`);
  rmSync(`${f.root}/loaded`);
  expect(
    Bun.spawnSync(["/usr/bin/osascript", `${app}/Contents/Resources/Scripts/main.scpt`]).exitCode,
  ).toBe(0);
  expect(existsSync(`${f.root}/loaded`)).toBe(true);
  expect(readFileSync(f.log, "utf8")).not.toContain('"-k"');
}, 30_000);
test("release is content addressed, exact, read-only and rejects changed, extra and missing files", async () => {
  const f = fixture();
  const release = await build(f);
  expect(validateRelease(release.root, release.id).id).toBe(release.id);
  expect(lstatSync(`${release.root}/src/local-console/runtime.ts`).mode & 0o222).toBe(0);
  chmodSync(`${release.root}/src/local-console/runtime.ts`, 0o600);
  writeFileSync(`${release.root}/src/local-console/runtime.ts`, "// damaged");
  expect(() => validateRelease(release.root, release.id)).toThrow();
}, 30_000);
test("fixture install checks copied runtime, repairs generated files, preserves all data and uninstalls only owned entries", async () => {
  const f = fixture();
  const independentBackupRoot = `${f.root}/independent-backups`;
  mkdirSync(independentBackupRoot, { mode: 0o700 });
  const release = await build(f);
  const installOptions = {
    ...f.options,
    release: release.root,
    releaseId: release.id,
    independentBackupRoot,
  };
  const result = await install(installOptions);
  expect(result.runtime_check.composition).toBe("verified");
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(release.id);
  const configPath = `${f.base}/data/config/runtime.json`;
  const config = readFileSync(configPath, "utf8");
  expect(lstatSync(configPath).mode & 0o777).toBe(0o600);
  expect(JSON.parse(config)).toMatchObject({
    source_roots: [`${f.base}/inbox`],
    independent_backup_root: independentBackupRoot,
  });
  const installedClaude = JSON.parse(config).dependencies.claude.path as string;
  expect(installedClaude).toStartWith(`${f.base}/dependencies/claude-2.1.0-`);
  expect(lstatSync(installedClaude).nlink).toBe(1);
  expect(lstatSync(installedClaude).mode & 0o777).toBe(0o500);
  expect(config).not.toContain(repository);
  const launcher = `${f.base}/bin/brain-local`;
  const plist = `${f.home}/Library/LaunchAgents/com.osborn.brain-local.plist`;
  const app = `${f.home}/Applications/OSBORN Brain.app`;
  const originalPlist = readFileSync(plist, "utf8");
  expect(originalPlist).toContain(`<string>${launcher}</string>`);
  expect(originalPlist).not.toMatch(/shell|-c<|TOKEN|claude|worktree/);
  for (const [file, body] of [
    [`${f.base}/data/brain.sqlite`, "synthetic DB sentinel"],
    [`${f.base}/inbox/public.md`, "public fixture"],
    [`${f.base}/data/backups/keep`, "backup sentinel"],
    [`${f.home}/Library/LaunchAgents/com.other.plist`, "unrelated"],
  ] as const)
    writeFileSync(file, body, { mode: 0o600 });
  const dataTime = lstatSync(`${f.base}/data/brain.sqlite`).mtimeMs;
  writeFileSync(plist, "damaged", { mode: 0o600 });
  await install(installOptions);
  expect(readFileSync(plist, "utf8")).toBe(originalPlist);
  expect(readFileSync(configPath, "utf8")).toBe(config);
  expect(lstatSync(`${f.base}/data/brain.sqlite`).mtimeMs).toBe(dataTime);
  renameFrozenDirectory(release.root, `${release.root}-hidden`);
  expect(existsSync(release.root)).toBe(false);
  const check = Bun.spawnSync([launcher, "check"], { cwd: f.root, env: { PATH: "/nonexistent" } });
  expect(check.exitCode).toBe(0);
  expect(JSON.parse(check.stdout.toString()).composition).toBe("verified");
  expect(check.stdout.toString()).not.toContain(f.root);
  await uninstall(f.options);
  expect(existsSync(plist)).toBe(false);
  expect(existsSync(app)).toBe(false);
  expect(existsSync(launcher)).toBe(false);
  expect(readFileSync(`${f.base}/data/brain.sqlite`, "utf8")).toBe("synthetic DB sentinel");
  expect(readFileSync(`${f.base}/inbox/public.md`, "utf8")).toBe("public fixture");
  expect(existsSync(independentBackupRoot)).toBe(true);
  expect(existsSync(`${f.base}/releases/${release.id}`)).toBe(true);
  expect(existsSync(installedClaude)).toBe(true);
  expect(readFileSync(`${f.home}/Library/LaunchAgents/com.other.plist`, "utf8")).toBe("unrelated");
  await uninstall(f.options);
}, 30_000);
test("unsafe destinations and symlink ancestors fail before generated service or data changes", async () => {
  const f = fixture();
  const release = await build(f);
  for (const base of [`${f.root}/../escape`, `${f.root}//escape`, "relative"])
    await expect(
      install({ ...f.options, base, release: release.root, releaseId: release.id }),
    ).rejects.toThrow();
  symlinkSync(f.home, `${f.root}/alias`);
  await expect(
    install({
      ...f.options,
      home: `${f.root}/alias`,
      release: release.root,
      releaseId: release.id,
    }),
  ).rejects.toThrow();
  chmodSync(f.home, 0o777);
  await expect(
    install({ ...f.options, release: release.root, releaseId: release.id }),
  ).rejects.toThrow();
  expect(existsSync(f.log)).toBe(false);
}, 30_000);

test("explicit versioned dependencies allow a current-user Homebrew-style ancestor only", async () => {
  const { inspect } = await import("../../ops/local-console/files.ts");
  const f = fixture();
  const prefix = `${f.root}/homebrew`;
  mkdirSync(prefix, { mode: 0o770 });
  chmodSync(prefix, 0o770);
  const binary = `${prefix}/tool`;
  writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  expect(() => inspect(binary)).toThrow("unsafe_ancestor_mode");
  expect(inspect(binary, false, true)?.isFile()).toBe(true);
}, 30_000);

test("generated plist has exactly the bounded service contract and app accepts no input", async () => {
  const { plist, launcher, appEntry, appInfo } = await import(
    "../../ops/local-console/generated.ts"
  );
  const { argumentsFor } = await import("../../ops/local-console/cli.ts");
  const f = fixture();
  const file = `${f.root}/agent.plist`;
  writeFileSync(file, plist(f.base), { mode: 0o600 });
  const parsed = Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", file]);
  expect(parsed.exitCode).toBe(0);
  expect(JSON.parse(parsed.stdout.toString())).toEqual({
    Label: "com.osborn.brain-local",
    ProgramArguments: [`${f.base}/bin/brain-local`],
    RunAtLoad: true,
    KeepAlive: { SuccessfulExit: false },
    ThrottleInterval: 30,
    ExitTimeOut: 300,
    ProcessType: "Background",
    Umask: 63,
    StandardOutPath: `${f.base}/data/logs/service.stdout.log`,
    StandardErrorPath: `${f.base}/data/logs/service.stderr.log`,
  });
  const open = `${f.root}/open`;
  writeFileSync(open, `#!/bin/sh\nprintf '%s\\n' "$@" > '${f.root}/opened'\n`, { mode: 0o700 });
  const app = `${f.root}/app`;
  writeFileSync(app, appEntry(process.getuid?.() ?? 1, f.options.launchctl, open), { mode: 0o700 });
  expect(Bun.spawnSync([app], { env: { PATH: "/missing" } }).exitCode).toBe(0);
  expect(readFileSync(`${f.root}/opened`, "utf8")).toBe("http://127.0.0.1:43127/\n");
  expect(readFileSync(f.log, "utf8")).toContain(
    JSON.stringify(["kickstart", `gui/${process.getuid?.()}/com.osborn.brain-local`]),
  );
  writeFileSync(`${f.root}/running`, "");
  writeFileSync(f.log, "");
  expect(Bun.spawnSync([app]).exitCode).toBe(0);
  expect(readFileSync(f.log, "utf8")).not.toContain("kickstart");
  const before = readFileSync(f.log, "utf8");
  expect(Bun.spawnSync([app, "http://evil.invalid/"]).exitCode).toBe(64);
  expect(readFileSync(f.log, "utf8")).toBe(before);
  expect(appInfo).toContain("<string>APPL</string>");
  expect(launcher(f.base, f.options.bun)).not.toContain(repository);
  for (const args of [
    ["install", "--token", "secret"],
    ["uninstall", "--label", "com.other"],
    ["build", "--source", "/a", "--source", "/b"],
  ])
    expect(() => argumentsFor(args)).toThrow("invalid_arguments");
}, 30_000);

async function sourceFixture(f: ReturnType<typeof fixture>) {
  const { PRODUCT_FILES } = await import("../../ops/local-console/release.ts");
  const { default: dependencies } = await import(
    "../../ops/local-console/runtime-dependencies.json"
  );
  const source = `${f.root}/development-checkout`;
  for (const key of [...PRODUCT_FILES, ...Object.keys(dependencies)]) {
    mkdirSync(path.dirname(`${source}/${key}`), { recursive: true, mode: 0o700 });
    writeFileSync(`${source}/${key}`, readFileSync(`${repository}/${key}`), { mode: 0o600 });
  }
  return source;
}
async function buildSource(source: string, destination: string) {
  return buildRelease({
    source,
    destination,
    curatorPackage: CURATOR_FIXTURE_ROOT,
    curatorManifest: CURATOR_FIXTURE_MANIFEST,
  });
}
test("copied runtime works after hiding the source checkout; release excludes private and development inputs", async () => {
  const f = fixture(),
    source = await sourceFixture(f);
  for (const key of [
    ".env",
    "credentials.json",
    ".git/config",
    "tests/private.ts",
    "research/raw.md",
    "tasks/input.json",
    "runtime/brain.sqlite",
    "vault/private.md",
  ]) {
    mkdirSync(path.dirname(`${source}/${key}`), { recursive: true, mode: 0o700 });
    writeFileSync(`${source}/${key}`, "synthetic-do-not-package", { mode: 0o600 });
  }
  const release = await buildSource(source, `${f.root}/release`);
  renameSync(source, `${source}-hidden`);
  const result = await install({ ...f.options, release: release.root, releaseId: release.id });
  expect(result.runtime_check.composition).toBe("verified");
  const { inventory } = await import("../../ops/local-console/files.ts");
  const files = inventory(`${f.base}/releases/${release.id}`);
  expect(files.some((k) => /^(tests|tasks|research|runtime|vault|\.git)\//.test(k))).toBe(false);
  for (const key of files)
    expect(readFileSync(`${release.root}/${key}`, "utf8")).not.toContain(
      "synthetic-do-not-package",
    );
  const run = Bun.spawnSync([`${f.base}/bin/brain-local`, "check"], {
    cwd: f.root,
    env: {
      PATH: "/does-not-exist",
      NODE_OPTIONS: "--require=/missing",
      BUN_OPTIONS: "--bad",
      NODE_PATH: source,
    },
  });
  expect(run.exitCode).toBe(0);
  expect(JSON.parse(run.stdout.toString()).model_work).toBe("not_started");
}, 30_000);
test("failed update activation restores the prior pointer, launcher, app and loaded service; retry succeeds", async () => {
  const f = fixture(),
    source = await sourceFixture(f);
  const first = await buildSource(source, `${f.root}/one`);
  await install({ ...f.options, release: first.root, releaseId: first.id });
  const config = readFileSync(`${f.base}/data/config/runtime.json`, "utf8");
  const cli = `${source}/src/cli/brain-local-runtime.ts`;
  writeFileSync(cli, `${readFileSync(cli, "utf8")}\n// synthetic update fixture\n`);
  const next = await buildSource(source, `${f.root}/two`);
  expect(next.id).not.toBe(first.id);
  writeFileSync(`${f.root}/fail-bootstrap`, "once", { mode: 0o600 });
  await expect(install({ ...f.options, release: next.root, releaseId: next.id })).rejects.toThrow(
    "service_bootstrap_failed",
  );
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(first.id);
  expect(readFileSync(`${f.base}/data/config/runtime.json`, "utf8")).toBe(config);
  expect(existsSync(`${f.root}/loaded`)).toBe(true);
  expect(readdirSync(`${f.home}/Applications`)).toEqual(["OSBORN Brain.app"]);
  expect(readdirSync(`${f.base}/releases`).some((k) => k.startsWith(".stage-"))).toBe(false);
  expect(Bun.spawnSync([`${f.base}/bin/brain-local`, "check"]).exitCode).toBe(0);
  await install({ ...f.options, release: next.root, releaseId: next.id });
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(next.id);
  expect(readFileSync(`${f.base}/data/config/runtime.json`, "utf8")).toBe(config);
}, 30_000);

async function pendingUpdateFixture() {
  const f = fixture();
  const source = await sourceFixture(f);
  const first = await buildSource(source, `${f.root}/one`);
  await install({ ...f.options, release: first.root, releaseId: first.id });
  const cli = `${source}/src/cli/brain-local-runtime.ts`;
  writeFileSync(cli, `${readFileSync(cli, "utf8")}\n// synthetic asynchronous restart fixture\n`);
  const next = await buildSource(source, `${f.root}/two`);
  return { ...f, first, next };
}

test("asynchronous bootout finishes before an update changes the old pointer or launcher", async () => {
  const f = await pendingUpdateFixture();
  const snapshot = Object.fromEntries(
    [`${f.base}/current-release`, `${f.base}/bin/brain-local`].map((file) => [
      file,
      readFileSync(file, "utf8"),
    ]),
  );
  writeFileSync(`${f.root}/stopping-snapshot`, JSON.stringify(snapshot), { mode: 0o600 });
  writeFileSync(`${f.root}/deferred-bootout`, "once", { mode: 0o600 });
  const outcome = await install({
    ...f.options,
    release: f.next.root,
    releaseId: f.next.id,
  }).then(
    () => "installed",
    (error: Error) => error.message,
  );
  expect(existsSync(`${f.root}/unsafe-transition`)).toBe(false);
  expect(outcome).toBe("installed");
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(f.next.id);
  expect(existsSync(`${f.root}/loaded`)).toBe(true);
  expect(existsSync(`${f.root}/stopping-print-count`)).toBe(false);
}, 30_000);

test("transient bootstrap code 5 recovers without rolling back a valid update", async () => {
  const f = await pendingUpdateFixture();
  const config = readFileSync(`${f.base}/data/config/runtime.json`, "utf8");
  writeFileSync(`${f.root}/transient-bootstrap`, JSON.stringify({ remaining: 2 }), {
    mode: 0o600,
  });
  await expect(
    install({ ...f.options, release: f.next.root, releaseId: f.next.id }),
  ).resolves.toMatchObject({ ok: true, release_id: f.next.id });
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(f.next.id);
  expect(readFileSync(`${f.base}/data/config/runtime.json`, "utf8")).toBe(config);
  expect(existsSync(`${f.root}/loaded`)).toBe(true);
  expect(existsSync(`${f.root}/transient-bootstrap`)).toBe(false);
}, 30_000);

test("permanent update activation failure still restores the old service through transient rollback code 5", async () => {
  const f = await pendingUpdateFixture();
  const config = readFileSync(`${f.base}/data/config/runtime.json`, "utf8");
  writeFileSync(`${f.root}/fail-bootstrap`, "once", { mode: 0o600 });
  writeFileSync(
    `${f.root}/transient-bootstrap`,
    JSON.stringify({ release_id: f.first.id, remaining: 2 }),
    { mode: 0o600 },
  );
  await expect(
    install({ ...f.options, release: f.next.root, releaseId: f.next.id }),
  ).rejects.toThrow("service_bootstrap_failed");
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(f.first.id);
  expect(readFileSync(`${f.base}/data/config/runtime.json`, "utf8")).toBe(config);
  expect(existsSync(`${f.root}/loaded`)).toBe(true);
  expect(existsSync(`${f.root}/transient-bootstrap`)).toBe(false);
}, 30_000);

test("failed pre-stop inspection does not boot out the service or change its pointer", async () => {
  const f = await pendingUpdateFixture();
  const app = `${f.home}/Applications/OSBORN Brain.app`;
  const originalApp = lstatSync(app).ino;
  // The install's initial loaded check succeeds; the inspection immediately before bootout fails.
  writeFileSync(`${f.root}/fail-print-after`, "1", { mode: 0o600 });
  writeFileSync(f.log, "");
  const outcome = await install({
    ...f.options,
    release: f.next.root,
    releaseId: f.next.id,
  }).catch((error: Error) => error.message);
  expect(readFileSync(f.log, "utf8")).not.toMatch(/bootout|bootstrap/);
  expect(outcome).toBe("service_inspection_failed");
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(f.first.id);
  expect(lstatSync(app).ino).toBe(originalApp);
  expect(existsSync(`${f.root}/loaded`)).toBe(true);
}, 30_000);

test("an accepted stop with unknown completion preserves the old pointer without restarting", async () => {
  const f = await pendingUpdateFixture();
  const app = `${f.home}/Applications/OSBORN Brain.app`;
  const originalApp = lstatSync(app).ino;
  writeFileSync(`${f.root}/fail-inspection-after-stop`, "once", { mode: 0o600 });
  writeFileSync(f.log, "");
  const outcome = await install({
    ...f.options,
    release: f.next.root,
    releaseId: f.next.id,
  }).catch((error: Error) => error.message);
  expect(readFileSync(f.log, "utf8")).toContain('"bootout"');
  expect(readFileSync(f.log, "utf8")).not.toContain('"bootstrap"');
  expect(outcome).toBe("activation_failed_recovery_required");
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(f.first.id);
  expect(lstatSync(app).ino).toBe(originalApp);
}, 30_000);

test("failed rollback stop retains the active release and both Apps for explicit recovery", async () => {
  const f = await pendingUpdateFixture();
  const applications = `${f.home}/Applications`;
  const app = `${applications}/OSBORN Brain.app`;
  const originalApp = lstatSync(app).ino;
  writeFileSync(`${f.root}/partial-bootstrap`, "once", { mode: 0o600 });
  writeFileSync(`${f.root}/fail-rollback-bootout`, "permanent", { mode: 0o600 });
  writeFileSync(f.log, "");
  const outcome = await install({
    ...f.options,
    release: f.next.root,
    releaseId: f.next.id,
  }).catch((error: Error) => error.message);
  expect(outcome).toBe("activation_failed_recovery_required");
  // The new worker may still be alive: do not give it a restored pointer or swap its App.
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(f.next.id);
  expect(lstatSync(app).ino).not.toBe(originalApp);
  expect(readFileSync(`${f.root}/loaded`, "utf8")).toBe("partial");
  const commands = readFileSync(f.log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(commands.filter((args) => args[0] === "bootstrap")).toHaveLength(1);
  const retainedOldApp = readdirSync(applications).find(
    (name) =>
      name.startsWith(".osborn-app-stage-") &&
      lstatSync(`${applications}/${name}`).ino === originalApp,
  );
  expect(retainedOldApp).toBeDefined();
  expect(existsSync(`${f.base}/releases/${f.first.id}`)).toBe(true);
  expect(existsSync(`${f.base}/releases/${f.next.id}`)).toBe(true);
}, 30_000);

test("runtime check failure and plist lint failure do not activate an update or alter prior service files", async () => {
  const f = fixture(),
    source = await sourceFixture(f);
  const first = await buildSource(source, `${f.root}/one`);
  await install({ ...f.options, release: first.root, releaseId: first.id });
  const before = readFileSync(f.log, "utf8");
  writeFileSync(
    `${source}/src/cli/brain-local-runtime.ts`,
    'throw new Error("synthetic check failure");\n',
  );
  const bad = await buildSource(source, `${f.root}/bad`);
  await expect(install({ ...f.options, release: bad.root, releaseId: bad.id })).rejects.toThrow(
    "runtime_check_failed",
  );
  expect(readFileSync(f.log, "utf8")).toBe(before);
  const fakePlutil = `${f.root}/plutil`;
  writeFileSync(fakePlutil, "#!/bin/sh\nexit 7\n", { mode: 0o700 });
  await expect(
    install({ ...f.options, plutil: fakePlutil, release: first.root, releaseId: first.id }),
  ).rejects.toThrow("plist_validation_failed");
  expect(readFileSync(f.log, "utf8")).toBe(before);
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(first.id);
  expect(readdirSync(`${f.home}/Applications`)).toEqual(["OSBORN Brain.app"]);
  expect(readdirSync(`${f.base}/releases`).some((k) => k.startsWith(".stage-"))).toBe(false);
}, 30_000);
test("exact inventory rejects missing and extra files, rehashed dependency drift, and forged release IDs", async () => {
  const f = fixture();
  const release = await build(f);
  const { copyRelease, PRODUCT_FILES } = await import("../../ops/local-console/release.ts");
  const { sha } = await import("../../ops/local-console/files.ts");
  for (const mutation of ["extra", "missing", "dependency"]) {
    const copy = `${f.root}/${mutation}`;
    copyRelease(release.root, copy, release.id);
    chmodSync(copy, 0o700);
    if (mutation === "extra") writeFileSync(`${copy}/.env`, "synthetic", { mode: 0o600 });
    if (mutation === "missing") {
      chmodSync(`${copy}/src/local-console`, 0o700);
      rmSync(`${copy}/src/local-console/page.ts`);
    }
    if (mutation === "dependency") {
      const key = "node_modules/fast-deep-equal/index.js";
      chmodSync(`${copy}/${key}`, 0o600);
      writeFileSync(`${copy}/${key}`, "module.exports=()=>true;");
      const manifest = JSON.parse(readFileSync(`${copy}/release-manifest.json`, "utf8"));
      manifest.files[key] = sha(readFileSync(`${copy}/${key}`));
      chmodSync(`${copy}/release-manifest.json`, 0o600);
      writeFileSync(`${copy}/release-manifest.json`, JSON.stringify(manifest));
      expect(() => validateRelease(copy, sha(JSON.stringify(manifest)))).toThrow(
        "dependency_package_drift",
      );
    } else expect(() => validateRelease(copy, release.id)).toThrow("release_inventory_mismatch");
  }
  expect(PRODUCT_FILES).toContain("src/local-console/backup-control.ts");
  expect(() => validateRelease(release.root, "0".repeat(64))).toThrow("release_manifest_mismatch");
}, 30_000);
test("dependency versions, private modes, hardlinks, symlink leaves and config drift fail closed", async () => {
  const f = fixture(),
    release = await build(f);
  const opts = { ...f.options, release: release.root, releaseId: release.id };
  await expect(install({ ...opts, claudeVersion: "9.9.9" })).rejects.toThrow("dependency_version");
  const fakeBun = `${f.root}/wrong-bun`;
  writeFileSync(fakeBun, "#!/bin/sh\nprintf '1.3.12\\n'\n", { mode: 0o700 });
  await expect(install({ ...opts, bun: fakeBun })).rejects.toThrow("dependency_version");
  const fakePy = `${f.root}/wrong-python`;
  writeFileSync(fakePy, "#!/bin/sh\nprintf 'Python 3.8.1\\n'\n", { mode: 0o700 });
  await expect(install({ ...opts, python: fakePy })).rejects.toThrow("dependency_version");
  await install(opts);
  const config = `${f.base}/data/config/runtime.json`,
    original = readFileSync(config, "utf8"),
    before = readFileSync(f.log, "utf8");
  for (const mutation of ["mode", "schema", "symlink", "hardlink"]) {
    if (mutation === "mode") chmodSync(config, 0o644);
    if (mutation === "schema")
      writeFileSync(config, JSON.stringify({ ...JSON.parse(original), token: "synthetic-secret" }));
    if (mutation === "symlink") {
      renameSync(config, `${config}.safe`);
      symlinkSync(`${config}.safe`, config);
    }
    if (mutation === "hardlink") {
      const { linkSync } = await import("node:fs");
      linkSync(config, `${f.root}/config-link`);
    }
    await expect(install(opts)).rejects.toThrow();
    expect(readFileSync(f.log, "utf8")).toBe(before);
    if (mutation === "symlink") {
      rmSync(config);
      renameSync(`${config}.safe`, config);
    }
    if (mutation === "hardlink") rmSync(`${f.root}/config-link`);
    chmodSync(config, 0o600);
    writeFileSync(config, original);
  }
  const app = `${f.home}/Applications/OSBORN Brain.app`;
  writeFileSync(`${app}/user-file`, "keep", { mode: 0o600 });
  await expect(uninstall(f.options)).rejects.toThrow("unmanaged_app_content");
  expect(readFileSync(`${app}/user-file`, "utf8")).toBe("keep");
}, 30_000);

test("stable launcher and generated app modes are repaired without rewriting data; installed uninstaller survives source removal", async () => {
  const f = fixture(),
    source = await sourceFixture(f);
  const release = await buildSource(source, `${f.root}/release`);
  await install({ ...f.options, release: release.root, releaseId: release.id });
  renameSync(source, `${source}-hidden`);
  const launcher = `${f.base}/bin/brain-local`,
    app = `${f.home}/Applications/OSBORN Brain.app/Contents/MacOS/OSBORN Brain`;
  const config = `${f.base}/data/config/runtime.json`,
    before = readFileSync(config, "utf8"),
    mtime = lstatSync(config).mtimeMs;
  chmodSync(launcher, 0o600);
  chmodSync(app, 0o600);
  writeFileSync(app, "damaged");
  await install({ ...f.options, release: release.root, releaseId: release.id });
  expect(lstatSync(launcher).mode & 0o777).toBe(0o700);
  expect(lstatSync(app).mode & 0o777).toBe(0o700);
  expect(lstatSync(config).mtimeMs).toBe(mtime);
  expect(readFileSync(config, "utf8")).toBe(before);
  const command = `${f.base}/releases/${release.id}/ops/local-console/cli.ts`;
  const result = Bun.spawnSync(
    [
      f.options.bun,
      "--no-env-file",
      command,
      "uninstall",
      "--home",
      f.home,
      "--python",
      f.options.python,
      "--launchctl",
      f.options.launchctl,
    ],
    { cwd: f.root, env: { PATH: "/missing" } },
  );
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual({ ok: true, preserved: true });
  expect(existsSync(launcher)).toBe(false);
  expect(existsSync(config)).toBe(true);
  expect(readFileSync(f.log, "utf8")).toContain(
    JSON.stringify(["bootout", `gui/${process.getuid?.()}/com.osborn.brain-local`]),
  );
}, 30_000);

test("rejects overlapping installation containers and non-normal trailing separators", async () => {
  const f = fixture(),
    release = await build(f);
  for (const base of [
    `${f.home}/Library`,
    `${f.home}/Library/LaunchAgents`,
    `${f.home}/Applications`,
    `${f.root}/target/`,
  ]) {
    await expect(
      install({ ...f.options, base, release: release.root, releaseId: release.id }),
    ).rejects.toThrow();
    expect(existsSync(f.log)).toBe(false);
  }
}, 30_000);

test("release inventory rejects unexpected empty directories and unsafe directory modes", async () => {
  const f = fixture(),
    release = await build(f);
  chmodSync(release.root, 0o700);
  mkdirSync(`${release.root}/.git`, { mode: 0o700 });
  expect(() => validateRelease(release.root, release.id)).toThrow("release_inventory_mismatch");
  rmSync(`${release.root}/.git`, { recursive: true });
  chmodSync(`${release.root}/src/local-console`, 0o777);
  expect(() => validateRelease(release.root, release.id)).toThrow();
}, 30_000);

test("existing data and config are never reconstructed or adopted implicitly", async () => {
  const f = fixture(),
    release = await build(f);
  const opts = { ...f.options, release: release.root, releaseId: release.id };
  await install(opts);
  const before = readFileSync(f.log, "utf8");
  rmSync(`${f.base}/data/config/local-console.json`);
  await expect(install(opts)).rejects.toThrow();
  expect(existsSync(`${f.base}/data/config/local-console.json`)).toBe(false);
  rmSync(`${f.base}/data/receipts`, { recursive: true });
  await expect(install(opts)).rejects.toThrow();
  expect(existsSync(`${f.base}/data/receipts`)).toBe(false);
  expect(readFileSync(f.log, "utf8")).toBe(before);
  const other = `${f.root}/unowned`;
  mkdirSync(`${other}/data`, { recursive: true, mode: 0o700 });
  writeFileSync(`${other}/data/brain.sqlite`, "existing data", { mode: 0o600 });
  await expect(install({ ...opts, base: other })).rejects.toThrow("unmanaged_destination");
  expect(readdirSync(`${other}/data`)).toEqual(["brain.sqlite"]);
}, 30_000);

test("a failed first install cleans transaction-owned data and releases and can be retried", async () => {
  const f = fixture(),
    release = await build(f);
  const plutil = `${f.root}/plutil`;
  writeFileSync(plutil, "#!/bin/sh\nexit 7\n", { mode: 0o700 });
  await expect(
    install({ ...f.options, plutil, release: release.root, releaseId: release.id }),
  ).rejects.toThrow("plist_validation_failed");
  expect(existsSync(`${f.base}/data`)).toBe(false);
  expect(existsSync(`${f.base}/current-release`)).toBe(false);
  expect(readdirSync(`${f.base}/releases`)).toEqual([]);
  expect(existsSync(f.log)).toBe(false);
  await install({ ...f.options, release: release.root, releaseId: release.id });
  expect(Bun.spawnSync([`${f.base}/bin/brain-local`, "check"]).exitCode).toBe(0);
}, 30_000);

test("partial bootstrap failure is booted out before restoring the previous service", async () => {
  const f = fixture(),
    source = await sourceFixture(f);
  const first = await buildSource(source, `${f.root}/one`);
  await install({ ...f.options, release: first.root, releaseId: first.id });
  const file = `${source}/src/cli/brain-local-runtime.ts`;
  writeFileSync(file, `${readFileSync(file, "utf8")}\n// update\n`);
  const next = await buildSource(source, `${f.root}/two`);
  writeFileSync(`${f.root}/partial-bootstrap`, "once", { mode: 0o600 });
  await expect(install({ ...f.options, release: next.root, releaseId: next.id })).rejects.toThrow(
    "service_bootstrap_failed",
  );
  expect(readFileSync(`${f.base}/current-release`, "utf8").trim()).toBe(first.id);
  expect(readFileSync(`${f.root}/loaded`, "utf8")).toBe("");
  expect(Bun.spawnSync([`${f.base}/bin/brain-local`, "check"]).exitCode).toBe(0);
}, 30_000);

test("uninstall rejects extra empty app directories and a failed bootout preserves every entry", async () => {
  const f = fixture(),
    release = await build(f);
  await install({ ...f.options, release: release.root, releaseId: release.id });
  const app = `${f.home}/Applications/OSBORN Brain.app`;
  mkdirSync(`${app}/user-directory`, { mode: 0o700 });
  await expect(uninstall(f.options)).rejects.toThrow("unmanaged_app_content");
  expect(existsSync(`${app}/user-directory`)).toBe(true);
  rmSync(`${app}/user-directory`, { recursive: true });
  writeFileSync(`${f.root}/fail-bootout`, "", { mode: 0o600 });
  await expect(uninstall(f.options)).rejects.toThrow("service_bootout_failed");
  expect(existsSync(app)).toBe(true);
  expect(existsSync(`${f.base}/bin/brain-local`)).toBe(true);
  expect(existsSync(`${f.home}/Library/LaunchAgents/com.osborn.brain-local.plist`)).toBe(true);
}, 30_000);

test("same release is data-idempotent and never reloads an already loaded exact service", async () => {
  const f = fixture(),
    release = await build(f);
  const options = { ...f.options, release: release.root, releaseId: release.id };
  await install(options);
  const { inventory } = await import("../../ops/local-console/files.ts");
  const snapshot = () =>
    Object.fromEntries(
      inventory(`${f.base}/data`).map((key) => [
        key,
        {
          bytes: readFileSync(`${f.base}/data/${key}`).toString("hex"),
          mtime: lstatSync(`${f.base}/data/${key}`).mtimeMs,
        },
      ]),
    );
  const before = snapshot();
  writeFileSync(f.log, "");
  await install(options);
  expect(snapshot()).toEqual(before);
  expect(
    readFileSync(f.log, "utf8")
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s)),
  ).toEqual([["print", `gui/${process.getuid?.()}/com.osborn.brain-local`]]);
}, 30_000);

test("an unowned loaded label is not replaced or booted out", async () => {
  const f = fixture(),
    release = await build(f);
  writeFileSync(`${f.root}/loaded`, "preexisting", { mode: 0o600 });
  await expect(
    install({ ...f.options, release: release.root, releaseId: release.id }),
  ).rejects.toThrow("unmanaged_service");
  expect(readFileSync(`${f.root}/loaded`, "utf8")).toBe("preexisting");
  expect(readFileSync(f.log, "utf8")).not.toMatch(/bootout|bootstrap/);
  expect(existsSync(`${f.base}/data`)).toBe(false);
}, 30_000);

test("first activation failure preserves anything the newly started service could have written", async () => {
  const f = fixture(),
    release = await build(f);
  const fake = readFileSync(f.options.launchctl, "utf8");
  writeFileSync(
    f.options.launchctl,
    fake.replace(
      "writeFileSync(root+'/loaded','partial');",
      `writeFileSync(root+'/loaded','partial');writeFileSync(${JSON.stringify(`${f.base}/data/brain.sqlite`)},'newly written data',{mode:0o600});`,
    ),
  );
  writeFileSync(`${f.root}/partial-bootstrap`, "once", { mode: 0o600 });
  const options = { ...f.options, release: release.root, releaseId: release.id };
  await expect(install(options)).rejects.toThrow("service_bootstrap_failed");
  expect(readFileSync(`${f.base}/data/brain.sqlite`, "utf8")).toBe("newly written data");
  await install(options);
  expect(readFileSync(`${f.base}/data/brain.sqlite`, "utf8")).toBe("newly written data");
}, 30_000);

test("Jev release closure is complete and old dependencies remain non-activatable", async () => {
  const f = fixture();
  const release = await build(f);
  const { PRODUCT_FILES, validateInstalledDependencyRelease } = await import(
    "../../ops/local-console/release.ts"
  );
  const files = [
    "src/shadow-review/jev.ts",
    "src/shadow-review/queue.ts",
    "src/shadow-review/pa-grant.ts",
    "src/shadow-review/pa-queue-binding.ts",
  ];
  for (const file of files) expect(PRODUCT_FILES).toContain(file);
  const prePa = await precedingRelease(f, release, files.slice(2));
  expect(validateInstalledDependencyRelease(prePa.root, prePa.id).id).toBe(prePa.id);
  expect(() => validateRelease(prePa.root, prePa.id)).toThrow("release_inventory_mismatch");
  const partialPa = await precedingRelease(f, release, [files[2] as string]);
  expect(() => validateInstalledDependencyRelease(partialPa.root, partialPa.id)).toThrow(
    "release_inventory_mismatch",
  );
  const old = await precedingRelease(f, release, files);
  expect(validateInstalledDependencyRelease(old.root, old.id).id).toBe(old.id);
  expect(() => validateRelease(old.root, old.id)).toThrow("release_inventory_mismatch");
  const partial = await precedingRelease(f, release, [files[0] as string]);
  expect(() => validateInstalledDependencyRelease(partial.root, partial.id)).toThrow(
    "release_inventory_mismatch",
  );
}, 30000);
