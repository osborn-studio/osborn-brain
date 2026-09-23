import { realpathSync, statfsSync, statSync } from "node:fs";
import { arch, cpus, freemem, hostname, platform, release, totalmem } from "node:os";
import { isAbsolute } from "node:path";

export function logicalCpuCount(cpuRecords: readonly unknown[]): number | null {
  return cpuRecords.length || null;
}

/** Local metadata only. No files read, commands spawned, or cloud identity inferred. */
export function probeHost(directory: string) {
  if (!isAbsolute(directory)) throw new Error("An absolute filesystem directory is required");
  const resolvedPath = realpathSync(directory);
  if (!statSync(resolvedPath).isDirectory()) throw new Error("Expected a directory");
  const fs = statfsSync(resolvedPath, { bigint: true });
  if (
    [fs.bsize, fs.blocks, fs.bfree, fs.bavail].some((value) => typeof value !== "bigint") ||
    fs.bsize <= 0n ||
    fs.blocks <= 0n ||
    fs.bfree < 0n ||
    fs.bavail < 0n ||
    fs.bavail > fs.bfree ||
    fs.bfree > fs.blocks
  ) {
    throw new Error("Unsupported filesystem counters");
  }
  const cpuCount = logicalCpuCount(cpus());
  return {
    probeVersion: "1.0.0",
    schemaVersion: "brain-host-observation/1" as const,
    scope: "executing_host_only" as const,
    observedAt: new Date().toISOString(),
    cloudIdentityVerified: false as const,
    productionAuthorized: false as const,
    host: {
      reportedHostname: hostname(),
      platform: platform(),
      kernelRelease: release(),
      architecture: arch(),
    },
    cpu: {
      logicalCount: cpuCount,
      interpretation: "OS-visible logical CPUs, not service quota",
    },
    memory: {
      totalBytes: String(totalmem()),
      osReportedFreeBytes: String(freemem()),
      interpretation:
        "OS-visible memory; free-memory semantics vary by OS/runtime and are not comparable across platforms; not service quota or allocatable capacity",
    },
    filesystem: {
      requestedPath: directory,
      resolvedPath,
      totalBytes: String(fs.blocks * fs.bsize),
      freeBytes: String(fs.bfree * fs.bsize),
      availableBytes: String(fs.bavail * fs.bsize),
      interpretation:
        "Selected filesystem counters, not directory usage or storage allocation approval",
    },
    runtime: { bunVersion: Bun.version },
    unmeasured: [
      ...(cpuCount === null ? ["logical_cpu_count"] : []),
      "cloud_instance_identity",
      "region",
      "pa_hosting",
      "colocation_decision",
      "service_quotas",
      "database",
      "proxy",
      "network_policy",
      "process_manager",
      "domains",
      "queue_limits",
      "log_retention",
      "model_budget",
      "backup_policy",
      "rpo",
      "rto",
      "cutover_window",
    ],
  };
}
