# D1 Linux runtime verification

Status: Linux source validation passed at `7e7de99` as recorded below; the PR7/PR8
integrated head requires a fresh CI run. No cloud service installed or started.

The preferred, conditional Brain target is Daoplatform (Ubuntu 24.04). PA remains on Vercel,
Alpha embeds OSanalyst on Vercel, and the Mac mini retains collection. This decision
supersedes the historical same-host PA/Brain assumption in the original D0 checklist.

## Reproducible checks

The existing check name `verify` is preserved as an aggregate that fails
unless both operating systems succeed. The source-preview workflow runs on macOS 14 and Ubuntu 24.04 with Bun 1.3.13.
Both install locked dependencies and bootstrap the pinned upstream before testing.

- macOS: `bun run verify` includes the native installer tests.
- Ubuntu: `bun run verify:linux` runs lint, types, tests and documentation checks.
  Only `tests/ops/local-console-install.test.ts` is excluded because the installer
  explicitly requires macOS, launchd and Apple's plutil. It remains required in
  the macOS job. Mock App shell tests still run on both platforms.
- The runtime `check` preflight and synthetic fixtures resolve the platform temporary directory to a canonical parent;
  on macOS this may be the user TMPDIR rather than the sticky shared `/private/tmp`.
  They do not create a fake `/private/tmp` on Linux or relax symlink protections.

The Linux check covers the existing runtime, single-writer locks, process shutdown,
SQLite persistence, backup/restore and synthetic PA handoff tests. Passing it does
not verify cloud credentials, real provider execution, network authentication,
resource isolation or production recovery. The macOS installer is not a Linux
installer. No cloud target is contacted by these checks.

## Daoplatform isolation is a release gate

The owner requires Brain not to impair existing Daoplatform services. Shared-host
placement is conditional on demonstrated isolation and sufficient measured headroom;
if this cannot be established, use a separate instance. Docker alone does not
isolate the host kernel, disk capacity or all I/O contention.

Before any deployment mutation on Daoplatform (including image pulls or network creation):

1. Record the current services, ports, CPU/memory pressure, disk/inode availability,
   I/O latency and existing service health over representative busy periods. Agree
   latency/error/availability limits before a trial; an idle snapshot is insufficient.
2. Do not install or upgrade host packages, Docker or containerd, change account
   privileges, or build images on the host. Review a prebuilt digest-pinned image
   and budget its download, unpacked size and layer retention before pulling it.
   Review an explicit resource budget that leaves headroom for those services.
   Enforce CPU, memory/swap and PID limits on Brain. Bound worker concurrency,
   model subprocess lifetime, upload size, queue size and retries. Unknown budgets
   block startup; do not use unlimited container defaults.
3. Use a dedicated non-login UID, isolated container network and owned data volume.
   Inspect current bridge/VPN/tunnel routes before assigning a non-overlapping subnet.
   Network creation changes host networking and requires review before execution.
   Use the unique compose project name `osborn-brain` and verify it is unused.
   Do not mount existing service data, credentials, the Docker socket, host root or
   host PID namespace. Drop unnecessary capabilities, disallow privilege escalation
   and use a read-only image with bounded writable temporary storage.
4. Verify storage quota support and impose limits on article/queue growth, backups
   and rotated logs (explicit Docker `max-size` and `max-file`). Ordinary bind mounts and Docker memory limits do not cap disk
   use. Verify block-I/O controls on the actual host and storage. If capacity/I/O
   cannot be bounded adequately, move Brain to a separate instance.
5. Reserve a nonconflicting loopback port. Publish explicitly to `127.0.0.1`,
   never to all interfaces; do not assume host firewall rules protect Docker ports. Do not edit the existing portal, Caddy,
   tunnel or database configuration. External ingress, service authentication and
   egress permissions require a separate reviewed configuration before exposure.
6. Run only generated fixtures in the first bounded trial, with external model
   calls disabled and network egress denied. Monitor existing services independently while exercising Brain
   processing, disk growth, restart and backup. Stop Brain on any agreed regression
   or loss of monitoring. Record the actual host results, not just CI results.
7. Rehearse stopping/removing only Brain by verified project name and ownership
   labels, retaining its owned data for diagnosis. Never run unscoped removal,
   pruning or volume deletion commands.
   Never restart Docker, reboot the host or stop shared services as a Brain rollback.
   Failed verification leaves Brain stopped. Production data transfer remains gated
   on grants, authenticated transport, backup/restore and single-writer handover.

Deployment configuration and live trial evidence remain outstanding. This document
sets requirements; it is not evidence that isolation has already been enforced.

## Required trial record (unknown means blocked)

The deployment operator must record the reviewer's approval and all values below
before host mutation; do not invent limits from the 2-core/8-GB plan alone.

| Field | Current value |
|---|---|
| Operator / reviewer / approved change window | unknown |
| Baseline duration and representative load | unknown |
| Existing-service health endpoints and baseline error/latency | unknown |
| Maximum error rate / latency regression / outage duration | unknown |
| CPU quota / memory / swap / PID / concurrency ceilings | unknown |
| Data / image / log / backup byte limits and minimum free space/inodes | unknown |
| Block device / I/O controls and measured latency threshold | unknown |
| Monitoring interval / external monitor / automatic stop mechanism | unknown |
| Trial duration / generated workload / rollback command and rehearsal | unknown |

A monitor gap, missing value or breached threshold must stop/prevent the Brain
trial. Quotas cannot guarantee zero disruption on a shared kernel; if the owner's
requirement demands independence from host failures, choose a separate instance.

## Source validation evidence (2026-09-23)

[GitHub Actions run 35869366242](https://github.com/osborn-studio/osborn-brain/actions/runs/35869366242)
verified commit `7e7de99`: Ubuntu 24.04 passed 640 tests; macOS 14 passed 679 tests;
both also passed lint, type checking and documentation checks. The aggregate
`verify` check passed. Lint retained 37 existing warnings.

The first Linux run exposed three failures in runtime preflight due to a hardcoded
macOS temporary path. The fix uses the canonical system temporary directory;
existing runtime/CLI tests passed on both platforms after the fix. No safety tests
were disabled. The only Linux exclusion is the 39-test native macOS installer file.

Two Claude CLI Opus 5.5 reviews informed the revisions. The final review reported
no blocking defect, with low-priority documentation/cancellation observations.
Model assertions that it inspected files or executed commands are not accepted as
verification: the reviews ran with tools disabled. The recorded CI run, not the
model's narrative, is the source of executed-check evidence. Raw model receipts
remain outside Git.

This evidence proves source compatibility within the tested environments. It does
not prove Daoplatform isolation, provider authentication or production readiness.
