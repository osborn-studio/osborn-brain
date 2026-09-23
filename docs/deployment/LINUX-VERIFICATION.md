# D1 Linux runtime verification

Status: development verification in progress; no cloud service installed or started.

The selected Brain target is Daoplatform (Ubuntu 24.04). PA remains on Vercel,
Alpha embeds OSanalyst on Vercel, and the Mac mini retains collection. This decision
supersedes the historical same-host PA/Brain assumption in the original D0 checklist.

## Reproducible checks

The source-preview workflow runs on macOS 14 and Ubuntu 24.04 with Bun 1.3.13.
Both install locked dependencies and bootstrap the pinned upstream before testing.

- macOS: `bun run verify` includes the native installer tests.
- Ubuntu: `bun run verify:linux` runs lint, types, tests and documentation checks.
  Only `tests/ops/local-console-install.test.ts` is excluded because the installer
  explicitly requires macOS, launchd and Apple's plutil. It remains required in
  the macOS job. Mock App shell tests still run on both platforms.
- The runtime `check` preflight and synthetic fixtures resolve the platform temporary directory to a canonical parent;
  they do not create a fake `/private/tmp` on Linux or relax symlink protections.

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

Before any Brain process starts on Daoplatform:

1. Record the current services, ports, CPU/memory pressure, disk/inode availability,
   I/O latency and existing service health over representative busy periods. Agree
   latency/error/availability limits before a trial; an idle snapshot is insufficient.
2. Review an explicit resource budget that leaves headroom for those services.
   Enforce CPU, memory/swap and PID limits on Brain. Bound worker concurrency,
   model subprocess lifetime, upload size, queue size and retries. Unknown budgets
   block startup; do not use unlimited container defaults.
3. Use a dedicated non-login UID, isolated container network and owned data volume.
   Do not mount existing service data, credentials, the Docker socket, host root or
   host PID namespace. Drop unnecessary capabilities, disallow privilege escalation
   and use a read-only image with bounded writable temporary storage.
4. Verify storage quota support and impose limits on article/queue growth, backups
   and rotated logs. Ordinary bind mounts and Docker memory limits do not cap disk
   use. Verify block-I/O controls on the actual host and storage. If capacity/I/O
   cannot be bounded adequately, move Brain to a separate instance.
5. Reserve a nonconflicting loopback port. Do not edit the existing portal, Caddy,
   tunnel or database configuration. External ingress, service authentication and
   egress permissions require a separate reviewed configuration before exposure.
6. Run only generated fixtures in the first bounded trial, with external model
   calls disabled. Monitor existing services independently while exercising Brain
   processing, disk growth, restart and backup. Stop Brain on any agreed regression
   or loss of monitoring. Record the actual host results, not just CI results.
7. Rehearse stopping/removing only Brain, retaining its owned data for diagnosis.
   Never restart Docker, reboot the host or stop shared services as a Brain rollback.
   Failed verification leaves Brain stopped. Production data transfer remains gated
   on grants, authenticated transport, backup/restore and single-writer handover.

Deployment configuration and live trial evidence remain outstanding. This document
sets requirements; it is not evidence that isolation has already been enforced.
