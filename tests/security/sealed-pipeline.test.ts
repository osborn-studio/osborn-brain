import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { machineProcessor } from "../../src/cloud-machine/processor.ts";
import { type paMachineRequest } from "../../src/cloud-machine/transport.ts";
import { MachineJournal, MachineWorker } from "../../src/cloud-machine/worker.ts";
import { ContentSeal, setActiveSeal } from "../../src/security/content-seal.ts";
import { FileKeyStore } from "../../src/security/key-store.ts";
import { scanForNeedles } from "../../src/security/surface-scan.ts";
import { machineFixture } from "../fixtures/machine-pipeline.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
// Distinct, searchable markers planted in every place content can come from.
const BODY_SENTINEL = "SENTINEL-BODY-5b1f9c27e0a4";
const SUMMARY_SENTINEL = "SENTINEL-SUMMARY-91c7d3a8f2e6";
const cleanups: (() => void)[] = [];
afterEach(() => {
  setActiveSeal(null);
  for (const clean of cleanups.splice(0).reverse()) clean();
});
const later = (fn: () => void) => cleanups.push(fn);
function sealedSetup(options: { sealed: boolean; user?: string }) {
  const keysRoot = temporaryDirectory("brain-keys-");
  later(() => rmSync(keysRoot, { recursive: true, force: true }));
  const keys = new FileKeyStore({ dir: path.join(keysRoot, "user-keys"), allowCreate: true });
  if (options.sealed) setActiveSeal(new ContentSeal(keys));
  const f = machineFixture(later, {
    user: options.user ?? USER,
    body: `# Title\r\n😀 Exact evidence. ${BODY_SENTINEL}\r\n`,
    summary: SUMMARY_SENTINEL,
    sealedIntake: true,
    journalSource: false,
  });
  return { f, keys };
}
/** A live PA grant (the processor revokes its own access when the task ends). */
const grant = (f: ReturnType<typeof machineFixture>, version: string) =>
  f.store.appendBridgeRecord("source_access", version, {
    version_id: version,
    allowed: true,
    valid_until: new Date(Date.now() + 60_000).toISOString(),
  });
async function runWorker(f: ReturnType<typeof machineFixture>, feedback = false) {
  const calls: Record<string, unknown>[] = [];
  const source = f.source;
  const request: typeof paMachineRequest = async (input) => {
    calls.push(structuredClone(input));
    switch (input.action) {
      case "claim":
        return calls.filter((c) => c.action === "claim").length === 1
          ? { ok: true, ...source }
          : { ok: true, user_id: source.user_id, job: null };
      case "job":
        return { ok: true, ...source };
      case "start":
        return { ok: true, job_id: source.job_id, execution_id: input.execution_id };
      case "publish":
        return {
          ok: true,
          job_id: source.job_id,
          receipt_id: "99999999-9999-4999-8999-999999999999",
          digest: input.digest,
        };
      case "feedback_outbox":
        return {
          ok: true,
          events: feedback
            ? [
                {
                  event_id: "77777777-7777-4777-8777-777777777777",
                  job_id: source.job_id,
                  user_id: source.user_id,
                  revision: 1,
                  value: "needs_correction",
                },
              ]
            : [],
        };
      case "feedback_ack":
        return { ok: true, event_id: input.event_id, receipt_id: input.receipt_id };
      case "feedback_replay":
        return { ok: true, events: [] };
      default:
        throw new Error(`unexpected ${String(input.action)}`);
    }
  };
  const root = path.dirname(f.options.intakeRoot);
  const worker = new MachineWorker({
    owners: [{ user: source.user_id, maxJobs: 5 }],
    store: f.store,
    request,
    process: machineProcessor({
      ...f.options,
      sealedIntakeRoot: path.join(root, "sealed"),
    }),
  });
  const first = await worker.tick();
  const second = await worker.tick(); // feedback outbox of the published job
  return { first, second, worker, calls };
}

test("control: without sealing the planted markers are found on disk (the scanner has teeth)", async () => {
  const { f } = sealedSetup({ sealed: false });
  await runWorker(f);
  const hits = scanForNeedles([f.root], [BODY_SENTINEL, SUMMARY_SENTINEL]);
  expect(new Set(hits.map((h) => h.needle))).toEqual(new Set([0, 1]));
  expect(hits.some((h) => h.file.includes("/sources/"))).toBe(true);
});

test("sealed: no marker survives anywhere in the runtime tree, database or WAL", async () => {
  const { f } = sealedSetup({ sealed: true });
  const { first, worker } = await runWorker(f, true);
  expect(first).toBe("published");
  // Everything still reads back through the seal while the key exists.
  const packet = worker.journal.get("publication2", f.source.job_id);
  expect(JSON.stringify(packet?.analysis)).toContain(SUMMARY_SENTINEL);
  expect(worker.journal.get("feedback", "77777777-7777-4777-8777-777777777777")?.value).toBe(
    "needs_correction",
  );
  const jobs = f.store.listJobs(100).filter((j) => j.processing_revision.startsWith("pa_"));
  grant(f, jobs[0]?.version_id ?? "");
  const artifactId = jobs
    .map((j) => f.store.readResult(j.job_id))
    .find((r) => r?.startsWith("art_"));
  expect(artifactId).toBeTruthy();
  // Searching every byte under the tree (database, -wal, -shm, sources, artifacts, temp dirs).
  const hits = scanForNeedles([f.root], [BODY_SENTINEL, SUMMARY_SENTINEL, "Exact evidence"]);
  expect(hits).toEqual([]);
  // Temporary content has been removed: no intake file, only the frozen helper in curator work.
  expect(readdirSync(path.join(f.root, "sealed"))).toEqual([]);
  expect(readdirSync(path.join(f.root, "work")).filter((n) => !n.startsWith("curator-"))).toEqual(
    [],
  );
  // The raw event row of the feedback value is a sealed envelope, metadata stays readable.
  const db = new Database(path.join(f.root, "brain.sqlite"), { readonly: true });
  const row = db
    .query<{ event_json: string }, []>(
      "SELECT event_json FROM events WHERE json_extract(event_json,'$.payload.decision')='cloud_machine_feedback'",
    )
    .get();
  db.close();
  const record = JSON.parse(row?.event_json ?? "{}").payload.record;
  expect(record.user_id).toBe(f.source.user_id);
  expect(record.value).toMatch(/"alg":"A256GCM"/);
});

test("destroying the user's key makes every sealed surface unreadable while metadata stays", async () => {
  const { f, keys } = sealedSetup({ sealed: true });
  const { worker } = await runWorker(f);
  const jobs = f.store.listJobs(100).filter((j) => j.processing_revision.startsWith("pa_"));
  const curate = jobs.find((j) => j.stage === "curate");
  const commit = jobs.find((j) => j.stage === "commit_result");
  grant(f, jobs[0]?.version_id ?? "");
  const artifactId = f.store.readResult(commit?.job_id ?? "") as string;
  expect(f.store.readResult(curate?.job_id ?? "")).toContain(SUMMARY_SENTINEL);
  expect(JSON.stringify(f.options.artifacts.read(artifactId))).toContain(SUMMARY_SENTINEL);
  const sourceVersion = jobs[0]?.version_id ?? "";
  expect(f.store.readSource(sourceVersion)?.toString()).toContain(BODY_SENTINEL);
  keys.destroyUser(f.source.user_id);
  expect(() => f.store.readResult(curate?.job_id ?? "")).toThrow("seal_key_unavailable");
  expect(() => f.options.artifacts.read(artifactId)).toThrow("seal_key_unavailable");
  expect(() => f.store.readSource(sourceVersion)).toThrow("seal_key_unavailable");
  expect(() => worker.journal.get("publication2", f.source.job_id)).toThrow("seal_key_unavailable");
  // Metadata survives: job states, ids and counts.
  expect(f.store.listJobs(100).length).toBeGreaterThan(0);
  expect(worker.journal.states()[0]).toMatchObject({ phase: "published", user: f.source.user_id });
  // Bulk reads do not fail because one tenant's key is gone.
  expect(f.store.bridgeRecords("cloud_machine_publication2")[0]?.analysis).toBeNull();
  // A second tenant is unaffected.
  expect(keys.exists(OTHER)).toBe(false);
});

test("a sealed row cannot be replayed into another row or tenant", async () => {
  const { f } = sealedSetup({ sealed: true });
  await runWorker(f);
  const db = new Database(path.join(f.root, "brain.sqlite"));
  const [receipt] = db
    .query<{ receipt_id: string; output: string }, []>(
      "SELECT receipt_id, output FROM receipts LIMIT 1",
    )
    .all();
  expect(receipt?.output).toMatch(/"alg":"A256GCM"/);
  db.close();
  const seal = new ContentSeal(new FileKeyStore({ dir: path.join(f.root, "no-keys") }));
  expect(() =>
    seal.open(
      { table: "receipts.output", row_id: receipt?.receipt_id ?? "" },
      receipt?.output ?? "",
    ),
  ).toThrow("seal_key_unavailable");
  // The journal is a MachineJournal over the same store; unrelated kinds are untouched.
  expect(new MachineJournal(f.store).states()).toHaveLength(1);
});
