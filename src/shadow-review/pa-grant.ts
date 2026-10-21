import { machineDigest, type PaSource, validatePaSource } from "../cloud-machine/projection.ts";
import { paMachineRequest, UUID } from "../cloud-machine/transport.ts";
import { articleBody } from "../local-console/source-quality.ts";
import { exactKeys } from "../local-console/store.ts";
import { type DispatchFence, type ReviewInput, validateInput } from "./jev.ts";

/** Live authorization metadata; never treated as a cached, signed, or perpetual capability. */
export function preparePaJevGrant(options: {
  source: PaSource;
  owner: string;
  grantId: string;
  assertLive: () => void;
  request?: typeof paMachineRequest;
}): (input: ReviewInput) => Promise<DispatchFence> {
  const owner = options.owner;
  const source = validatePaSource(structuredClone(options.source), owner);
  const grantId = options.grantId;
  if (!UUID.test(grantId)) throw new Error("invalid_shadow_grant");
  const request = options.request ?? paMachineRequest;
  return async (input) => {
    validateInput(input);
    if (input.document !== articleBody(source.body)) throw new Error("shadow_source_mismatch");
    options.assertLive();
    const started = performance.now();
    const result = await request({
      action: "shadow_check",
      job_id: source.job_id,
      grant_id: grantId,
      user_id: owner,
    });
    try {
      const g = result?.grant as Record<string, unknown>;
      exactKeys(g, [
        "protocol",
        "id",
        "job_id",
        "owner",
        "pins",
        "provider",
        "purpose",
        "model",
        "expires_at",
        "checked_at",
      ]);
      if (
        result.ok !== true ||
        g.protocol !== "pa-brain-jev-grant/1" ||
        g.id !== grantId ||
        g.job_id !== source.job_id ||
        g.owner !== owner ||
        g.provider !== "typesafe" ||
        g.purpose !== "evidence_shadow" ||
        g.model !== "jev-1.13.0" ||
        machineDigest(g.pins) !== machineDigest(source.pins) ||
        typeof g.expires_at !== "string" ||
        typeof g.checked_at !== "string"
      )
        throw new Error();
      const expires = Date.parse(g.expires_at),
        checked = Date.parse(g.checked_at);
      if (
        !Number.isFinite(expires) ||
        !Number.isFinite(checked) ||
        expires > Date.parse(source.job.expires_at)
      )
        throw new Error();
      const fence = () => {
        options.assertLive();
        const now = Date.now();
        if (
          performance.now() - started > 5000 ||
          expires <= now ||
          now - checked > 5000 ||
          checked - now > 1000
        )
          throw new Error("shadow_grant_stale");
      };
      fence();
      return Object.assign(fence, {
        notAfterMs: Math.floor(
          Math.min(
            expires,
            checked + 5000,
            Date.now() + Math.max(0, 5000 - (performance.now() - started)),
          ),
        ),
      });
    } catch {
      throw new Error("invalid_shadow_grant");
    }
  };
}
