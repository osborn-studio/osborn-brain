#!/usr/bin/env bun
import { install, uninstall } from "./install.ts";
import { buildRelease } from "./release.ts";

/** Explicit paths only. No shell expansion, credential flags, or arbitrary launchd target. */
export function argumentsFor(args: string[]) {
  const command = args[0];
  const allowed =
    command === "build"
      ? ["source", "destination", "curator-package", "curator-manifest"]
      : command === "install"
        ? [
            "release",
            "release-id",
            "bun",
            "claude",
            "claude-version",
            "python",
            "base",
            "home",
            "launchctl",
            "plutil",
            "independent-backup-root",
            "ima-inbox-root",
            "ima-captured-after",
            "ima-interval-seconds",
            "retire-ima-inbox",
          ]
        : command === "uninstall"
          ? ["python", "base", "home", "launchctl", "plutil"]
          : [];
  if (!allowed.length || args.length % 2 !== 1) throw new Error("invalid_arguments");
  const values: Record<string, string> = {};
  for (let i = 1; i < args.length; i += 2) {
    const flag = args[i]?.slice(2),
      value = args[i + 1];
    if (
      !args[i]?.startsWith("--") ||
      !flag ||
      !allowed.includes(flag) ||
      !value ||
      Object.hasOwn(values, flag)
    )
      throw new Error("invalid_arguments");
    values[flag] = value;
  }
  const hasInbox = ["ima-inbox-root", "ima-captured-after", "ima-interval-seconds"].some(
    (flag) => values[flag] !== undefined,
  );
  if (hasInbox && (!values["ima-inbox-root"] || !values["ima-captured-after"]))
    throw new Error("invalid_arguments");
  if (
    values["retire-ima-inbox"] !== undefined &&
    (values["retire-ima-inbox"] !== "yes" || hasInbox)
  )
    throw new Error("invalid_arguments");
  const interval = values["ima-interval-seconds"];
  if (
    interval !== undefined &&
    (!/^[0-9]+$/.test(interval) || Number(interval) < 60 || Number(interval) > 3600)
  )
    throw new Error("invalid_arguments");
  return { command, values };
}
export async function main(args: string[]) {
  const { command, values: v } = argumentsFor(args);
  const need = (k: string) => {
    const value = v[k];
    if (!value) throw new Error("invalid_arguments");
    return value;
  };
  if (command === "build")
    return buildRelease({
      source: need("source"),
      destination: need("destination"),
      curatorPackage: need("curator-package"),
      curatorManifest: need("curator-manifest"),
    });
  const destination = {
    python: need("python"),
    ...(v.base ? { base: v.base } : {}),
    ...(v.home ? { home: v.home } : {}),
    ...(v.launchctl ? { launchctl: v.launchctl } : {}),
    ...(v.plutil ? { plutil: v.plutil } : {}),
    ...(v["independent-backup-root"]
      ? { independentBackupRoot: v["independent-backup-root"] }
      : {}),
  };
  if (command === "uninstall") return uninstall(destination);
  return install({
    ...destination,
    release: need("release"),
    releaseId: need("release-id"),
    bun: need("bun"),
    claude: need("claude"),
    claudeVersion: need("claude-version"),
    ...(v["ima-inbox-root"]
      ? {
          imaInbox: {
            root: need("ima-inbox-root"),
            captured_after: need("ima-captured-after"),
            interval_seconds: Number(v["ima-interval-seconds"] ?? "60"),
          },
        }
      : {}),
    ...(v["retire-ima-inbox"] === "yes" ? { retireImaInbox: true } : {}),
  });
}
if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2))));
  } catch {
    console.error(JSON.stringify({ ok: false, error: "local_console_install_failed" }));
    process.exitCode = 1;
  }
}
