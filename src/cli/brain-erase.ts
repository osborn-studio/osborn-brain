#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import path from "node:path";
import { boundVersion } from "../cloud-machine/budget.ts";
import { machineOwners } from "../cloud-machine/owners.ts";
import { paMachineRequest } from "../cloud-machine/transport.ts";
import { acquireInstanceLock, currentIdentity } from "../local-console/instance-lock.ts";
import type { EraseError } from "../security/erase.ts";
import {
  fenceSocketPath,
  fenceViaSocket,
  offlineAbortedJobs,
  purgeStoppedWorkspaces,
} from "../security/fence.ts";
import { OperationLocked } from "../security/ops-lock.ts";
import { sealingPaths } from "../security/paths.ts";
import { openSealRuntime, sweepIntake } from "../security/seal-runtime.ts";

// Erase one user (spec 7.4). Run as the service user on the Brain host; the PA egress socket is
// group-reachable by that user only.
//   erase  <user> --config <runtime.json> [--wait-ms N]   persist erase_op, then steps 0-4
//   resume <op_id> --config <runtime.json> [--wait-ms N]  continue an unfinished op (also with the service stopped)
//   status --config <runtime.json>                        unfinished erase ops
export const ERASE_EXIT_CODES = { ok: 0, invalid_arguments: 2, pending: 3, failed: 4 } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function runErase(
  args: readonly string[],
  overrides: Partial<Parameters<typeof openSealRuntime>[1]> & {
    request?: typeof paMachineRequest;
    sealRuntime?: ReturnType<typeof openSealRuntime>;
  } = {},
): Promise<{ exitCode: number; output: string }> {
  const [command, subject, ...rest] = args;
  const flagsAt = command === "status" ? 1 : 2;
  const flags = args.slice(flagsAt);
  const value = (name: string) => {
    const at = flags.indexOf(name);
    return at >= 0 ? flags[at + 1] : undefined;
  };
  void rest;
  const config = value("--config");
  const target = command === "status" ? undefined : subject;
  if (
    !["erase", "resume", "status"].includes(command ?? "") ||
    !config ||
    !path.isAbsolute(config) ||
    (command !== "status" &&
      (!target || (command === "erase" ? !UUID.test(target) : !UUID.test(target))))
  )
    return {
      exitCode: ERASE_EXIT_CODES.invalid_arguments,
      output: JSON.stringify({ ok: false, error: "invalid_arguments" }),
    };
  try {
    const runtime = JSON.parse(readFileSync(config, "utf8"));
    if (!runtime?.cloud_machine?.sealing) throw new Error("sealing_not_configured");
    const paths = sealingPaths(runtime.runtime_root);
    const sealed = overrides.sealRuntime ?? openSealRuntime(paths, { allowCreate: false });
    if (command === "status") {
      return {
        exitCode: ERASE_EXIT_CODES.ok,
        output: JSON.stringify({
          ok: true,
          unfinished: sealed.ops.incomplete().map((op) => ({
            op_id: op.op_id,
            user: op.user,
            steps: op.steps.map((s) => s.step),
          })),
        }),
      };
    }
    const owners = machineOwners(runtime.cloud_machine);
    const first = owners[0]?.user ?? "";
    // The bound version the tenant's usage is priced against (its budget's tariff and ceilings).
    const basis = (user: string) => {
      const budget = owners.find((o) => o.user === user)?.budget;
      return budget ? boundVersion(budget) : "unbound";
    };
    const runner = sealed.eraseRunner({
      request: overrides.request ?? paMachineRequest,
      waitMs: Number(value("--wait-ms") ?? 0),
      // Online: the running service fences the tenant. Offline only with proof that no instance is
      // alive: taking the runtime's own instance lock fails while a service (or an unprovable
      // process) holds it, and the erase then stays pending.
      fence: async (user) => {
        const online = await fenceViaSocket(fenceSocketPath(runtime.runtime_root), user);
        if (online) return online;
        const lock = acquireInstanceLock(runtime.runtime_root, currentIdentity());
        try {
          // Plaintext left by a crashed run must be gone before the fence is confirmed.
          purgeStoppedWorkspaces(runtime.runtime_root, () => sweepIntake(paths.intakeDir, user));
          return offlineAbortedJobs(
            path.join(runtime.runtime_root, "brain.sqlite"),
            path.join(runtime.runtime_root, "sources"),
            user,
            basis(user),
            first,
          );
        } finally {
          lock.release();
        }
      },
    });
    const op =
      command === "erase"
        ? await runner.erase(target as string)
        : await runner.resume(target as string);
    return {
      exitCode: ERASE_EXIT_CODES.ok,
      output: JSON.stringify({
        ok: true,
        op_id: op.op_id,
        user: op.user,
        steps: op.steps.map((s) => s.step),
      }),
    };
  } catch (error) {
    const code =
      error instanceof OperationLocked
        ? error.code
        : typeof (error as EraseError).code === "string"
          ? (error as EraseError).code
          : "erase_failed";
    const pending = ["escrow_pending", "ledger_unavailable", "key_operation_in_progress"].includes(
      code,
    );
    return {
      exitCode: pending ? ERASE_EXIT_CODES.pending : ERASE_EXIT_CODES.failed,
      output: JSON.stringify({ ok: false, error: code, resumable: true }),
    };
  }
}
if (import.meta.main) {
  const { exitCode, output } = await runErase(process.argv.slice(2));
  (exitCode === 0 ? console.log : console.error)(output);
  process.exitCode = exitCode;
}
