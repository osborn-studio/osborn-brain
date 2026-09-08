import { spawnSync } from "node:child_process";
import { chmodSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { inventory } from "./files.ts";
import { appEntry, appInfo } from "./generated.ts";

// Only the system AppleScript applet resources are owned by the installer. The
// resource archive varies by macOS version; unknown files still block replacement.
export const APP_FILES = [
  "Contents/Info.plist",
  "Contents/MacOS/OSBORN Brain",
  "Contents/PkgInfo",
  "Contents/Resources/applet.icns",
  "Contents/Resources/applet.rsrc",
  "Contents/Resources/Assets.car",
  "Contents/Resources/Scripts/main.scpt",
  "Contents/_CodeSignature/CodeResources",
];

/** Build using macOS system tools; no Xcode, running agent, or source checkout at launch. */
export function buildApp(
  root: string,
  uid: number,
  launchctl: string,
  open: string,
  agentPlist?: string,
  readinessProbe: string | null = "/usr/bin/curl",
) {
  const command = appEntry(uid, launchctl, open, agentPlist, readinessProbe);
  const literal = command.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
  const source = `on run\n  do shell script "${literal}"\nend run\non reopen\n  run\nend reopen\n`;
  const run = (binary: string, args: string[]) => {
    const result = spawnSync(binary, args, {
      shell: false,
      cwd: "/",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      timeout: 30_000,
      maxBuffer: 64 * 1024,
    });
    if (result.error || result.status !== 0) throw new Error("app_build_failed");
  };
  // osacompile cannot build into an existing empty directory. Keep its new target
  // inside our reserved private staging directory until compilation succeeds.
  const compiled = `${root}/launcher.app`;
  run("/usr/bin/osacompile", ["-o", compiled, "-e", source]);
  renameSync(`${compiled}/Contents`, `${root}/Contents`);
  rmdirSync(compiled);
  renameSync(`${root}/Contents/MacOS/applet`, `${root}/Contents/MacOS/OSBORN Brain`);
  writeFileSync(`${root}/Contents/Info.plist`, appInfo);
  run("/usr/bin/codesign", ["--force", "--sign", "-", root]);
  run("/usr/bin/codesign", ["--verify", "--strict", root]);
  const dirs: string[] = [];
  const files = inventory(root, false, dirs);
  if (files.some((file) => !APP_FILES.includes(file))) throw new Error("app_inventory_mismatch");
  for (const file of files)
    chmodSync(`${root}/${file}`, file === "Contents/MacOS/OSBORN Brain" ? 0o700 : 0o600);
  for (const dir of dirs) chmodSync(`${root}/${dir}`, 0o700);
  chmodSync(root, 0o700);
}
