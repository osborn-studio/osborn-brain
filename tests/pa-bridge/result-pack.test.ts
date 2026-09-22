import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BrainResultEnvelope,
  canonicalize,
  digest,
  type SourceRef,
  sha256,
  type TrustedConfig,
} from "../../src/pa-bridge/contracts.ts";
import {
  createResultPack,
  type ResultPackInput,
  requireDailyBaseline,
  verifyResultPackDirectory,
} from "../../src/pa-bridge/result-pack.ts";
import resultGolden from "../fixtures/pa-bridge/s1/golden/brain-result.json";
import configGolden from "../fixtures/pa-bridge/s1/golden/trusted-config.json";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function destination() {
  const root = await mkdtemp(join(tmpdir(), "brain-result-test-"));
  roots.push(root);
  return join(root, "pack");
}
function input(display = false): ResultPackInput {
  const source = structuredClone(resultGolden.source_refs[0]) as SourceRef | undefined;
  if (!source) throw new Error("missing fixture");
  const config = structuredClone(configGolden) as TrustedConfig;
  if (display) {
    config.grant.purpose = "pa_reader_display";
    config.grant.recipient_system = "pa-reader";
  }
  const text = "合成 Wiki：保留来源。";
  const result: BrainResultEnvelope = {
    ...structuredClone(resultGolden),
    display_payload_ref: display ? "display.txt" : null,
    content_sha256: sha256(text),
  } as BrainResultEnvelope;
  return {
    result,
    displayText: display ? text : null,
    references: {
      schema_name: "brain-reference-manifest",
      schema_version: "1.0",
      sources: [
        {
          source_ref: source,
          rights_policy_ref: config.rights.policy_id,
          rights_policy_version: config.rights.version,
          grant_id: config.grant.grant_id,
        },
      ],
      claims: [
        {
          claim_id: "claim-one",
          text: display ? "保留来源" : null,
          source_ref: source,
          span: {
            normalized_text_sha256: sha256("保留来源"),
            unit: "utf8_bytes",
            start: 0,
            end: 12,
          },
          quote: display ? "保留来源" : null,
        },
      ],
    },
    researchCandidates: [],
    rights: [config.rights],
    grants: [config.grant],
    producerCommit: "1".repeat(40),
    createdAt: "2026-09-22T12:00:00.000Z",
    sourceCutoffAt: "2026-09-22T08:00:00.000Z",
    exportPolicyRef: config.grant.grant_id,
  };
}
const gate = (value: ResultPackInput) => {
  const rights = value.rights[0];
  const grant = value.grants[0];
  if (!rights || !grant) throw new Error("missing fixture grant");
  return {
    ownerScope: value.result.owner_scope,
    now: new Date(value.createdAt),
    trustedDisplayConfigs: [{ rights, grant }],
  };
};

describe("independent Brain result packages", () => {
  test("metadata-only result is independently readable without granting body access", async () => {
    const root = await destination();
    const value = input();
    const created = await createResultPack(root, value);
    const read = await verifyResultPackDirectory(root);
    expect(read.manifest.payload_digest).toBe(created.manifest.payload_digest);
    expect(read.result).toEqual(value.result);
    expect(read.displayText).toBeNull();
    expect(read.references.claims[0]?.quote).toBeNull();
    expect(() => requireDailyBaseline(read, gate(value))).toThrow("not_daily_baseline");
    await expect(createResultPack(root, value)).rejects.toThrow("destination_exists");
  });
  test("only accepted independent baseline with matching trusted display grants enters reader", async () => {
    const root = await destination();
    const value = input(true);
    value.result.evaluation_mode = "baseline";
    value.result.exposure_status = "independent";
    value.result.review_status = "accepted";
    value.result.reviewed_by = value.result.owner_scope.user_id;
    value.result.validity = "current";
    const pack = await createResultPack(root, value);
    expect(requireDailyBaseline(pack, gate(value)) === value.displayText).toBe(true);
    expect(() => requireDailyBaseline(pack, { ...gate(value), trustedDisplayConfigs: [] })).toThrow(
      "policy_blocked",
    );
    expect(() =>
      requireDailyBaseline(pack, { ...gate(value), now: new Date("2028-01-01T00:00:00Z") }),
    ).toThrow("policy_blocked");
    expect(() =>
      requireDailyBaseline(
        { ...pack, result: { ...pack.result, exposure_status: "assisted_exposed" } },
        gate(value),
      ),
    ).toThrow("not_daily_baseline");
  });
  test("fixture can carry explicitly authorized synthetic display but cannot masquerade as baseline", async () => {
    const value = input(true);
    const pack = await createResultPack(await destination(), value);
    expect(pack.displayText).toBe(value.displayText);
    expect(() => requireDailyBaseline(pack, gate(value))).toThrow("not_daily_baseline");
    const forged = {
      ...pack,
      result: {
        ...pack.result,
        evaluation_mode: "baseline" as const,
        exposure_status: "independent" as const,
        review_status: "accepted" as const,
        reviewed_by: pack.result.owner_scope.user_id,
        validity: "current" as const,
      },
    };
    expect(() => requireDailyBaseline(forged, gate(value))).toThrow("hash_mismatch");
  });
  test("processing-only grant cannot leak text through body, quoted claim or research reason", async () => {
    const value = input();
    const claim = value.references.claims[0];
    if (!claim) throw new Error("missing fixture claim");
    claim.quote = "保留来源";
    await expect(createResultPack(await destination(), value)).rejects.toThrow("policy_blocked");
    const body = input();
    body.displayText = "hidden";
    body.result.display_payload_ref = "display.txt";
    body.result.content_sha256 = sha256("hidden");
    await expect(createResultPack(await destination(), body)).rejects.toThrow("policy_blocked");
  });
  test("corrupt bytes, duplicate JSON keys, extra files and absolute display paths are rejected", async () => {
    const root = await destination();
    await createResultPack(root, input());
    const original = await readFile(join(root, "references.json"));
    await writeFile(join(root, "references.json"), "corrupt");
    await expect(verifyResultPackDirectory(root)).rejects.toThrow("hash_mismatch");
    await writeFile(join(root, "references.json"), original);
    await writeFile(join(root, "unexpected.txt"), "extra");
    await expect(verifyResultPackDirectory(root)).rejects.toThrow("invalid_schema");
    const bad = input();
    bad.result.display_payload_ref = "/private/article.txt";
    await expect(createResultPack(await destination(), bad)).rejects.toThrow();
    const other = await destination();
    await createResultPack(other, input());
    const manifest = await readFile(join(other, "manifest.json"), "utf8");
    await writeFile(
      join(other, "manifest.json"),
      manifest.replace("{", '{"schema_name":"brain-result-pack",'),
    );
    await expect(verifyResultPackDirectory(other)).rejects.toThrow("duplicate_key");
  });
  test("UTF-8 corruption remains rejected even when manifest hashes are recomputed", async () => {
    const root = await destination();
    await createResultPack(root, input(true));
    const bytes = Buffer.from([0xff]);
    await writeFile(join(root, "display.txt"), bytes);
    const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
    const entry = manifest.payload_manifest.find(
      (row: { relative_path: string }) => row.relative_path === "display.txt",
    );
    entry.sha256 = sha256(bytes);
    entry.size_bytes = bytes.length;
    manifest.payload_digest = digest(manifest.payload_manifest);
    await writeFile(join(root, "manifest.json"), canonicalize(manifest));
    await expect(verifyResultPackDirectory(root)).rejects.toThrow("invalid_utf8");
  });
  test("symbolic links are rejected instead of reading another local source", async () => {
    const root = await destination();
    await createResultPack(root, input());
    await rm(join(root, "references.json"));
    await symlink("result.json", join(root, "references.json"));
    await expect(verifyResultPackDirectory(root)).rejects.toThrow("invalid_path");
  });
});
