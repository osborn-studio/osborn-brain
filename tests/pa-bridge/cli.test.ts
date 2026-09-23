import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  bridgeCliError,
  DEMO_PERIOD,
  DEMO_SCOPE,
  parseBridgeArguments,
  runBridgeCli,
  startBridgeDemo,
} from "../../src/cli/brain-pa-bridge.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const roots: string[] = [];
const running: Awaited<ReturnType<typeof startBridgeDemo>>[] = [];
afterEach(async () => {
  for (const demo of running.splice(0)) await demo.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function directory() {
  const root = temporaryDirectory("brain-bridge-cli-test-");
  roots.push(root);
  return path.join(root, "runtime");
}
const fixtures = path.resolve(import.meta.dir, "../fixtures/pa-bridge/s1");

test("demo arguments require explicit absolute owned runtime and reject installed port or unknown options", () => {
  expect(parseBridgeArguments(["demo", "--runtime", "/private/tmp/demo"])).toEqual({
    command: "demo",
    runtime: "/private/tmp/demo",
    port: 0,
  });
  for (const args of [
    ["demo"],
    ["demo", "--runtime", "relative"],
    ["demo", "--runtime", "/tmp/x", "--port", "43127"],
    ["demo", "--runtime", "/tmp/x", "--port", "-1"],
    ["demo", "--runtime", "/tmp/x", "--port", "65536"],
    ["demo", "--runtime", "/tmp/x", "--runtime", "/tmp/y"],
    ["demo", "--runtime", "/tmp/x", "--env", "/private/live.env"],
  ])
    expect(() => parseBridgeArguments(args)).toThrow();
});

test("demo imports real frozen engineering package and only creates pending candidate; reopening is idempotent", async () => {
  const runtime = directory();
  const first = await startBridgeDemo({ runtime });
  running.push(first);
  expect(first.server.port).not.toBe(43127);
  expect(first.receipt.status).toBe("accepted");
  expect(first.candidate.review_status).toBe("pending");
  expect(first.candidate.evaluation_period_id).toBe(DEMO_PERIOD);
  expect(first.store.listWikiRevisions()).toEqual([]);
  expect(first.store.listJudgments()).toEqual([]);
  expect(first.bridge.mappings()).toHaveLength(1);
  const originalId = first.candidate.candidate_id;
  const originalMapping = first.bridge.mappings()[0];
  if (!originalMapping) throw new Error("missing_demo_mapping");
  expect(() =>
    first.control.batch({
      version_ids: [originalMapping?.version_id ?? ""],
      question: "合成test",
      revision: "blocked",
      policy: { sensitivity: "public", provider_policy: "cloud_allowed" },
    }),
  ).toThrow("external_processing_denied");
  const page = await fetch(first.server.url);
  const html = await page.text();
  expect(html).toContain("/assets/extension.js");
  expect(html).toContain(`value="${DEMO_PERIOD}" readonly`);
  const cookie = page.headers.get("set-cookie")?.split(";")[0] ?? "";
  const status = await fetch(new URL("/api/bridge", first.server.url), { headers: { cookie } });
  const snapshot = (await status.json()) as {
    candidates: { candidate_id: string }[];
    revisions: unknown[];
  };
  expect(snapshot.candidates[0]?.candidate_id).toBe(originalId);
  expect(snapshot.revisions).toEqual([]);
  expect((await fetch(new URL("/api/bridge", first.server.url))).status).toBe(401);
  await expect(startBridgeDemo({ runtime })).rejects.toThrow("runtime_busy");
  await first.shutdown();
  running.splice(running.indexOf(first), 1);
  const second = await startBridgeDemo({ runtime });
  running.push(second);
  expect(second.receipt.status).toBe("duplicate");
  expect(second.candidate.candidate_id).toBe(originalId);
  expect(second.bridge.mappings()).toEqual([originalMapping]);
  expect(second.store.listWikiRevisions()).toEqual([]);
  expect(second.bridge.records("candidate")).toHaveLength(1);
});

test("launcher refuses existing unowned contents, permissive runtime and symlink paths without rewriting files", async () => {
  const runtime = directory();
  mkdirSync(runtime, { mode: 0o700 });
  writeFileSync(path.join(runtime, "preserve.txt"), "user original");
  await expect(startBridgeDemo({ runtime })).rejects.toThrow("runtime_not_owned");
  expect(readFileSync(path.join(runtime, "preserve.txt"), "utf8")).toBe("user original");
  const permissive = directory();
  mkdirSync(permissive, { mode: 0o755 });
  chmodSync(permissive, 0o755);
  await expect(startBridgeDemo({ runtime: permissive })).rejects.toThrow(
    "unsafe_runtime_permissions",
  );
  const alias = directory();
  symlinkSync(runtime, alias);
  await expect(startBridgeDemo({ runtime: alias })).rejects.toThrow("unsafe_runtime");
  const parentAlias = path.join(path.dirname(alias), "alias");
  symlinkSync(path.dirname(runtime), parentAlias);
  await expect(startBridgeDemo({ runtime: path.join(parentAlias, "new") })).rejects.toThrow(
    "unsafe_runtime",
  );
});

test("reopen refuses swapped database hardlink and does not touch unrelated target", async () => {
  const runtime = directory();
  const demo = await startBridgeDemo({ runtime });
  await demo.shutdown();
  const target = path.join(path.dirname(runtime), "unrelated.sqlite");
  writeFileSync(target, "unrelated sentinel");
  rmSync(path.join(runtime, "shadow.sqlite"));
  linkSync(target, path.join(runtime, "shadow.sqlite"));
  await expect(startBridgeDemo({ runtime })).rejects.toThrow("unsafe_runtime");
  expect(readFileSync(target, "utf8")).toBe("unrelated sentinel");
});

test("verify-source CLI validates package scope and never prints original text or absolute paths on failure", async () => {
  const out: string[] = [];
  const errors: string[] = [];
  const output = {
    write: (line: string) => {
      out.push(line);
    },
    error: (line: string) => {
      errors.push(line);
    },
  };
  const args = [
    "verify-source",
    "--pack",
    path.join(fixtures, "persisted-sample"),
    "--config",
    path.join(fixtures, "persisted-sample-config.json"),
    "--owner",
    DEMO_SCOPE.user_id,
    "--workspace",
    "null",
  ];
  expect(await runBridgeCli(args, output)).toBe(0);
  expect(JSON.parse(out[0] ?? "{}").payload_digest).toBe(
    "aaafbf77b13d7bcd657aeaa0d5e721359232f3e8e117ed69ecae83ac44857a06",
  );
  expect(out[0]).not.toContain("/Volumes/");
  const wrong = [...args];
  wrong[wrong.indexOf("--owner") + 1] = "99999999-9999-4999-8999-999999999999";
  expect(await runBridgeCli(wrong, output)).toBe(1);
  expect(JSON.parse(errors[0] ?? "{}").error).toBe("scope_denied");
  expect(bridgeCliError(new Error("secret original article /Users/private"))).toBe(
    "operation_failed",
  );
  expect(await runBridgeCli(["verify-result", "--pack", "/private/does-not-exist"], output)).toBe(
    1,
  );
  expect(errors.join("\n")).not.toContain("/private/");
});

test("published CLI invocation can verify offline with env-file loading disabled", async () => {
  const process = Bun.spawn(
    [
      "bun",
      "--no-env-file",
      path.resolve(import.meta.dir, "../../src/cli/brain-pa-bridge.ts"),
      "verify-source",
      "--pack",
      path.join(fixtures, "golden/source-pack"),
      "--config",
      path.join(fixtures, "golden/trusted-config.json"),
      "--owner",
      DEMO_SCOPE.user_id,
      "--workspace",
      "null",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  expect(code).toBe(0);
  expect(stderr).toBe("");
  expect(JSON.parse(stdout).payload_digest).toBe(
    "524988b7bfba31bc22c6e066f8c9c8f7519c53a5c66370da8330a413b2cca47e",
  );
});

test("demo CLI prints bounded fixture notice and SIGTERM releases its own lock", async () => {
  const runtime = directory();
  const child = Bun.spawn(
    [
      "bun",
      "--no-env-file",
      path.resolve(import.meta.dir, "../../src/cli/brain-pa-bridge.ts"),
      "demo",
      "--runtime",
      runtime,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const reader = child.stdout.getReader();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const first = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("demo_start_timeout")), 5000);
      }),
    ]);
    clearTimeout(timeout);
    const report = JSON.parse(new TextDecoder().decode(first.value));
    expect(report.material_mode).toBe("fixture");
    expect(report.budget_micros).toBe(0);
    expect(report.external_processing).toBe("deny");
    expect(report.candidate_review_status).toBe("pending");
    expect(report.evaluation_period_id).toBe(DEMO_PERIOD);
    expect(report.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#brain-bridge$/);
    expect(report.url).not.toContain(":43127/");
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stderr).text()).toBe("");
    expect(existsSync(path.join(runtime, ".brain-s2-demo.lock"))).toBe(false);
    expect(existsSync(path.join(runtime, "brain.sqlite"))).toBe(true);
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
    child.kill("SIGTERM");
    await child.exited;
  }
});
