import { afterEach, describe, expect, test } from "bun:test";
import { cp, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  authorize,
  CONTRACT_DIGEST,
  canonicalize,
  digest,
  parseStrict,
  readPackDirectory,
  type Scope,
  sha256,
  type TrustedConfig,
  type VerificationOptions,
  validate,
  verifySourcePack,
  verifySourcePackDirectory,
} from "../../src/pa-bridge/contracts.ts";

const fixture = resolve(import.meta.dir, "../fixtures/pa-bridge/s1");
const scope: Scope = { user_id: "11111111-1111-4111-8111-111111111111", workspace_id: null };
const now = new Date("2026-09-22T12:00:00.000Z");
const dirs: string[] = [];
const config = async (name = "golden/trusted-config.json") =>
  parseStrict(await readFile(join(fixture, name))) as TrustedConfig;
const options = async (): Promise<VerificationOptions> => ({
  trustedConfig: await config(),
  scope,
  purpose: "local_brain_processing",
  recipient: "brain-local",
  now,
});
async function temp() {
  const dir = await mkdtemp(join(tmpdir(), "brain-pa-contract-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("frozen PA contract and independent source-pack validation", () => {
  test("accepts original golden, source bytes and frozen digest without PA code", async () => {
    expect(CONTRACT_DIGEST).toBe(
      "0332392777529977ded8d4bb7aa7726b1709cd3215f7c5a59933349b89109a35",
    );
    const result = await verifySourcePackDirectory(
      join(fixture, "golden/source-pack"),
      await options(),
    );
    expect(result.payload_digest).toBe(
      "524988b7bfba31bc22c6e066f8c9c8f7519c53a5c66370da8330a413b2cca47e",
    );
    expect(result.source_ref).toEqual(result.record.source_ref);
    expect(result.manifest.producer_commit).toBe("182e384e61e527ee31750bebcc30cf85676b7ef2");
    expect(sha256(result.raw_bytes ?? Buffer.alloc(0)) === result.source_ref.raw_sha256).toBe(true);
    expect(result.raw_text).toContain("\r\n");
  });
  test("accepts copied actual PostgreSQL sample without database, model or API", async () => {
    const result = await verifySourcePackDirectory(join(fixture, "persisted-sample"), {
      ...(await options()),
      trustedConfig: await config("persisted-sample-config.json"),
    });
    expect(result.payload_digest).toBe(
      "aaafbf77b13d7bcd657aeaa0d5e721359232f3e8e117ed69ecae83ac44857a06",
    );
    expect(result.source_ref.version_id).toBe("eddaa2c9-1ded-42f7-9498-99613638023f");
  });
  test("rejects all five PA failure golden with original error class", async () => {
    const failures = parseStrict(await readFile(join(fixture, "golden/failures.json"))) as Record<
      string,
      { error: string }
    >;
    for (const [name, { error }] of Object.entries(failures)) {
      const opts = {
        ...(await options()),
        trustedConfig: await config(`golden/failures/${name}-config.json`),
      };
      if (name === "scope")
        opts.scope = { ...scope, user_id: "99999999-9999-4999-8999-999999999999" };
      await expect(
        verifySourcePackDirectory(join(fixture, "golden/failures", name), opts),
      ).rejects.toThrow(error);
    }
  });
  test("validates PA feedback/control/result envelopes and rejects unknown core keys", async () => {
    const feedback = parseStrict(await readFile(join(fixture, "golden/feedback.json")));
    expect(canonicalize(validate("FeedbackEnvelope", feedback))).toBe(canonicalize(feedback));
    const controls = parseStrict(
      await readFile(join(fixture, "golden/controls.json")),
    ) as unknown[];
    for (const event of controls) validate("FeedbackEnvelope", event);
    validate(
      "BrainResultEnvelope",
      parseStrict(await readFile(join(fixture, "golden/brain-result.json"))),
    );
    expect(() => validate("FeedbackEnvelope", { ...(feedback as object), injected: true })).toThrow(
      "invalid_schema",
    );
  });
  test("never treats embedded rights as trusted local authorization; enforces time and purpose", async () => {
    const files = await readPackDirectory(join(fixture, "golden/source-pack"));
    const opts = await options();
    expect(() =>
      verifySourcePack(files, {
        ...opts,
        trustedConfig: undefined,
      } as unknown as VerificationOptions),
    ).toThrow("policy_blocked");
    expect(() => verifySourcePack(files, { ...opts, purpose: "pa_reader_display" })).toThrow(
      "policy_blocked",
    );
    expect(() => verifySourcePack(files, { ...opts, recipient: "unknown-recipient" })).toThrow(
      "policy_blocked",
    );
    expect(() =>
      verifySourcePack(files, { ...opts, now: new Date("2028-01-01T00:00:00Z") }),
    ).toThrow("policy_blocked");
    expect(() =>
      verifySourcePack(files, { ...opts, now: new Date("2026-01-01T00:00:00Z") }),
    ).toThrow("policy_blocked");
    const { record } = verifySourcePack(files, opts);
    expect(() =>
      authorize({
        ...opts.trustedConfig,
        grant: {
          ...record.grant,
          purpose: "external_model_processing",
          recipient_system: "test-model",
        },
        source: record.source_version,
        scope,
        purpose: "external_model_processing",
        recipient: "test-model",
        now,
      }),
    ).toThrow("policy_blocked");
  });
  test("rejects extra files, byte changes, unsorted manifests and traversal", async () => {
    const files = await readPackDirectory(join(fixture, "golden/source-pack"));
    const opts = await options();
    expect(() => verifySourcePack({ ...files, "extra.txt": Buffer.from("extra") }, opts)).toThrow(
      "invalid_schema",
    );
    expect(() =>
      verifySourcePack({ ...files, "snapshots/raw.txt": Buffer.from("changed") }, opts),
    ).toThrow("hash_mismatch");
    expect(() =>
      verifySourcePack({ ...files, "../escape.txt": Buffer.from("extra") }, opts),
    ).toThrow("invalid_path");
    const m = parseStrict(files["manifest.json"] ?? "") as {
      payload_manifest: unknown[];
      payload_digest: string;
    };
    m.payload_manifest.reverse();
    m.payload_digest = digest(m.payload_manifest);
    expect(() =>
      verifySourcePack({ ...files, "manifest.json": Buffer.from(canonicalize(m)) }, opts),
    ).toThrow("invalid_schema");
  });
  test("rejects symlink roots, inner symlink, hardlink and count/size bounds", async () => {
    const root = await temp();
    const input = join(root, "input");
    await cp(join(fixture, "golden/source-pack"), input, { recursive: true });
    await symlink(input, join(root, "link"));
    await expect(readPackDirectory(join(root, "link"))).rejects.toThrow("invalid_path");
    await symlink(join(input, "source.json"), join(input, "extra.json"));
    await expect(readPackDirectory(input)).rejects.toThrow("invalid_path");
    await rm(join(input, "extra.json"));
    await link(join(input, "source.json"), join(input, "hard.json"));
    await expect(readPackDirectory(input)).rejects.toThrow("input_limit");
    const big = join(root, "big");
    await mkdir(big);
    await writeFile(join(big, "big.txt"), Buffer.alloc(2 * 1024 * 1024 + 1));
    await expect(readPackDirectory(big)).rejects.toThrow("input_limit");
    const many = join(root, "many");
    await mkdir(many);
    await Promise.all(
      Array.from({ length: 129 }, (_, i) => writeFile(join(many, `file${i}.txt`), "")),
    );
    await expect(readPackDirectory(many)).rejects.toThrow("input_limit");
  });
});

describe("pa-jcs/1.0 strict parser", () => {
  test("rejects duplicate keys before loss, malformed UTF-8/Unicode and unsafe numbers", () => {
    for (const text of [
      '{"a":1,"a":2}',
      '{"a":1,"\\u0061":2}',
      "[NaN]",
      "[Infinity]",
      "[9007199254740992]",
      "[1e400]",
      '["\\ud800"]',
      '{"x":1,}',
      "[1,]",
      "[01]",
    ]) {
      expect(() => parseStrict(text)).toThrow();
    }
    expect(() => parseStrict(Buffer.from([0xc3, 0x28]))).toThrow("invalid_schema");
    expect(() => parseStrict(`${"[".repeat(34)}0${"]".repeat(34)}`)).toThrow("input_limit");
    expect(() => parseStrict(" ".repeat(2 * 1024 * 1024 + 1))).toThrow("input_limit");
  });
  test("uses UTF-16 order and ECMAScript serialization without normalizing text", () => {
    expect(canonicalize(parseStrict('{"z":-0,"a":1e-7,"emoji":"😀","combining":"é"}'))).toBe(
      '{"a":1e-7,"combining":"é","emoji":"😀","z":0}',
    );
    expect(digest({ x: "é" })).not.toBe(digest({ x: "é" }));
    expect(Object.getPrototypeOf(parseStrict('{"__proto__":{"safe":true}}'))).toBeNull();
    expect(() => canonicalize({ bad: undefined })).toThrow("invalid_schema");
    expect(() => canonicalize(new Date())).toThrow("invalid_schema");
  });
});
