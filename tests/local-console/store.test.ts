import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { projectCanonicalRegistry } from "../../src/domain/canonical-events.ts";
import { analyzeArticle, buildSemanticPrompt } from "../../src/local-console/scoring.ts";
import { LocalConsoleStore, STAGES } from "../../src/local-console/store.ts";

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("required fixture value missing");
  return value;
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});
async function fixture() {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), "brain-store-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const snapshots = path.join(root, "snapshots");
  await mkdir(source);
  await mkdir(snapshots);
  const locator = path.join(source, "a.md");
  await writeFile(locator, "# Synthetic source\n");
  const database = path.join(root, "brain.sqlite");
  let time = Date.parse("2026-09-06T00:00:00Z");
  const options = { path: database, snapshots, now: () => time };
  const store = new LocalConsoleStore(options);
  cleanup.push(async () => store.close());
  return {
    root,
    source,
    snapshots,
    locator,
    database,
    store,
    options,
    advance: () => {
      time += 10000;
    },
    input: { locator, allowlist: [source], sourceKey: "fixture:1" },
  };
}
test("same bytes reuse identity/version/jobs; changed bytes and locator aliases retain cnt_ identity", async () => {
  const f = await fixture();
  const first = await f.store.ingest(f.input);
  const events = f.store.events().length;
  const snapshotFiles = await readdir(f.snapshots);
  expect(await f.store.ingest(f.input)).toEqual(first);
  expect(f.store.events()).toHaveLength(events);
  expect(await readdir(f.snapshots)).toEqual(snapshotFiles);
  await writeFile(f.locator, "# New fixture bytes\n");
  const next = await f.store.ingest(f.input);
  expect(next.canonical_id).toBe(first.canonical_id);
  expect(next.version_id).not.toBe(first.version_id);
  const reservations = await readdir(f.snapshots);
  const moved = path.join(f.source, "renamed.md");
  await rename(f.locator, moved);
  expect(await f.store.ingest({ ...f.input, locator: moved })).toEqual(next);
  expect(f.store.locators(first.canonical_id)).toContain(f.locator);
  expect(f.store.locators(first.canonical_id)).toContain(moved);
  expect(await readdir(f.snapshots)).toEqual(reservations);
  expect(f.store.recoverSnapshots().map((item) => item.kind)).toEqual(["registered", "registered"]);
  expect(f.store.jobs(first.version_id).map((job) => job.stage)).toEqual([...STAGES]);
  expect(
    projectCanonicalRegistry(f.store.events()).objects.map((object) => object.canonicalId),
  ).toEqual([first.canonical_id]);
});
test("renamed unchanged source registers one alias and reuses its snapshot across restart", async () => {
  const f = await fixture();
  const bytes = await readFile(f.locator);
  const first = await f.store.ingest(f.input);
  const versions = f.store.versions();
  const jobs = f.store.jobs(first.version_id);
  const attempts = f.store.attempts(required(jobs[0]).job_id);
  const reservations = await readdir(f.snapshots);
  const inventory = f.store.recoverSnapshots();
  const events = f.store.events().length;
  const moved = path.join(f.source, "renamed.md");
  await rename(f.locator, moved);
  f.store.close();
  const reopened = new LocalConsoleStore(f.options);
  cleanup.push(async () => reopened.close());
  expect(await reopened.ingest({ ...f.input, locator: moved })).toEqual(first);
  expect(reopened.locators(first.canonical_id)).toEqual([f.locator, moved]);
  expect(reopened.events()).toHaveLength(events + 1);
  expect(reopened.versions()).toEqual(versions);
  expect(reopened.jobs(first.version_id)).toEqual(jobs);
  expect(reopened.attempts(required(jobs[0]).job_id)).toEqual(attempts);
  expect(await readdir(f.snapshots)).toEqual(reservations);
  expect(reopened.recoverSnapshots()).toEqual(inventory);
  expect(inventory.map((item) => item.kind)).toEqual(["registered"]);
  expect(await reopened.ingest({ locator: moved, allowlist: [f.source] })).toEqual(first);
  expect(reopened.events()).toHaveLength(events + 1);
  expect(await readdir(f.snapshots)).toEqual(reservations);
  expect(reopened.readSource(first.version_id)).toEqual(bytes);
  expect(await readFile(moved)).toEqual(bytes);
});

test("alias event failure rolls back the alias without publishing or deleting a snapshot", async () => {
  const f = await fixture();
  const first = await f.store.ingest(f.input);
  const versions = f.store.versions();
  const events = f.store.events();
  const reservations = await readdir(f.snapshots);
  const moved = path.join(f.source, "renamed.md");
  await rename(f.locator, moved);
  const db = new Database(f.database);
  cleanup.push(async () => db.close());
  db.run(
    "CREATE TRIGGER fixture_alias_abort BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'alias rollback'); END",
  );
  await expect(f.store.ingest({ ...f.input, locator: moved })).rejects.toThrow("alias rollback");
  expect(f.store.locators(first.canonical_id)).toEqual([f.locator]);
  expect(f.store.events()).toEqual(events);
  expect(f.store.versions()).toEqual(versions);
  expect(await readdir(f.snapshots)).toEqual(reservations);
  expect(f.store.recoverSnapshots().map((item) => item.kind)).toEqual(["registered"]);
  db.run("DROP TRIGGER fixture_alias_abort");
  expect(await f.store.ingest({ ...f.input, locator: moved })).toEqual(first);
  expect(f.store.locators(first.canonical_id)).toContain(moved);
  expect(f.store.readSource(first.version_id)).toEqual(await readFile(moved));
});

test("renamed source cannot mask a missing or corrupted registered snapshot", async () => {
  for (const damage of ["missing", "corrupt"] as const) {
    const f = await fixture();
    const bytes = await readFile(f.locator);
    const first = await f.store.ingest(f.input);
    const snapshot = JSON.parse(required(f.store.versions()[0]).snapshot_json) as {
      raw_path: string;
    };
    const reservations = await readdir(f.snapshots);
    const events = f.store.events();
    const moved = path.join(f.source, "renamed.md");
    await rename(f.locator, moved);
    if (damage === "missing") await rm(snapshot.raw_path);
    else await writeFile(snapshot.raw_path, "corrupt fixture");
    await expect(f.store.ingest({ ...f.input, locator: moved })).rejects.toThrow();
    expect(f.store.locators(first.canonical_id)).toEqual([f.locator]);
    expect(f.store.events()).toEqual(events);
    expect(await readdir(f.snapshots)).toEqual(reservations);
    expect(f.store.recoverSnapshots().map((item) => item.kind)).toEqual(["unavailable"]);
    expect(f.store.readSource(first.version_id)).toBeNull();
    expect(await readFile(moved)).toEqual(bytes);
  }
});
test("pause survives restart; manual claim preserves pause and stage order; stale leases cannot finish", async () => {
  const f = await fixture();
  const version = await f.store.ingest(f.input);
  const jobs = f.store.jobs(version.version_id);
  const rule = required(jobs[1]);
  expect(f.store.claim(rule.job_id, { manual: false })).toBeNull();
  expect(f.store.claim(required(jobs[2]).job_id, { manual: true })).toBeNull();
  const old = required(f.store.claim(rule.job_id, { manual: true }));
  expect(old.worker_id).toBeTruthy();
  f.advance();
  f.store.recoverAttempts(() => false);
  const current = required(f.store.claim(rule.job_id, { manual: true }));
  expect(() => f.store.finish(rule.job_id, old.lease_token, { output: "late" })).toThrow(
    "stale_lease",
  );
  f.store.finish(rule.job_id, current.lease_token, { output: "verified fixture result" });
  expect(f.store.isPaused()).toBe(true);
  f.store.close();
  const reopened = new LocalConsoleStore(f.options);
  cleanup.push(async () => reopened.close());
  expect(reopened.isPaused()).toBe(true);
  expect(required(reopened.jobs(version.version_id)[1]).state).toBe("succeeded");
});
test("document, version, jobs and append-only events roll back together on an event failure", async () => {
  const f = await fixture();
  const db = new Database(f.database);
  db.run(
    "CREATE TRIGGER fixture_abort BEFORE INSERT ON events WHEN json_extract(NEW.event_json, '$.payload.state') = 'succeeded' BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END",
  );
  await expect(f.store.ingest(f.input)).rejects.toThrow("fixture rollback");
  expect(f.store.versions()).toEqual([]);
  expect(f.store.events()).toHaveLength(4);
  for (const table of ["documents", "versions", "jobs", "attempts", "results", "locators"]) {
    expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(0);
  }
  expect(f.store.recoverSnapshots().map((item) => item.kind)).toEqual(["orphan"]);
  expect(() => db.run("DELETE FROM events")).toThrow("append-only");
  expect(() => db.run("UPDATE events SET event_json = event_json")).toThrow("append-only");
  db.close();
  expect(await readFile(f.locator, "utf8")).toBe("# Synthetic source\n");
});

test("durable validated deterministic receipt is reused after restart without a new attempt", async () => {
  const f = await fixture();
  const version = await f.store.ingest(f.input);
  const job = required(f.store.jobs(version.version_id)[1]);
  const attempt = required(f.store.claim(job.job_id, { manual: true }));
  const receipt = {
    receipt_id: "fixture-rule-receipt",
    input_hash: attempt.input_hash,
    output: "synthetic deterministic score",
    raw_receipt: "fixture rule-engine bytes; no model call",
    validator: "fixture-rule/v1",
  };
  expect(f.store.saveValidatedReceipt(job.job_id, attempt.lease_token, receipt)).toBe("saved");
  expect(f.store.saveValidatedReceipt(job.job_id, attempt.lease_token, receipt)).toBe("duplicate");
  expect(f.store.readResult(job.job_id)).toBeNull();
  f.store.close();
  const reopened = new LocalConsoleStore(f.options);
  cleanup.push(async () => reopened.close());
  reopened.recoverAttempts(() => false);
  expect(reopened.readResult(job.job_id)).toBe(receipt.output);
  expect(reopened.attempts(job.job_id)).toHaveLength(1);
  expect(reopened.claim(job.job_id, { manual: true })).toBeNull();
  expect(() => reopened.finish(job.job_id, attempt.lease_token, { output: "late" })).toThrow(
    "stale_lease",
  );
});

test("explicit retry reuses an already saved receipt instead of issuing a new attempt", async () => {
  const f = await fixture();
  const version = await f.store.ingest(f.input);
  const job = required(f.store.jobs(version.version_id)[1]);
  const attempt = required(f.store.claim(job.job_id, { manual: true }));
  f.store.saveValidatedReceipt(job.job_id, attempt.lease_token, {
    receipt_id: "saved-rule",
    input_hash: attempt.input_hash,
    output: "fixture rule score",
    raw_receipt: "deterministic fixture receipt",
    validator: "fixture-rule/v1",
  });
  f.store.fail(job.job_id, attempt.lease_token, "failed", "dependency_unavailable");
  f.store.retry(job.job_id);
  expect(f.store.claim(job.job_id, { manual: true })).toBeNull();
  expect(f.store.readResult(job.job_id)).toBe("fixture rule score");
  expect(f.store.attempts(job.job_id)).toHaveLength(1);
});

test("unknown external outcome persists and cannot be claimed automatically or completed without a receipt", async () => {
  const f = await fixture();
  const version = await f.store.ingest(f.input);
  const jobs = f.store.jobs(version.version_id);
  const rule = required(f.store.claim(required(jobs[1]).job_id, { manual: true }));
  f.store.finish(rule.job_id, rule.lease_token, { output: "rule fixture" });
  const model = required(f.store.claim(required(jobs[2]).job_id, { manual: true }));
  expect(() =>
    f.store.finish(model.job_id, model.lease_token, { output: "not a receipt" }),
  ).toThrow("validated_receipt_required");
  f.store.createBudgetBatch({ batch_id: "legacy-test", job_ids: [model.job_id], max_calls: 12 });
  f.store.reserveBudget(model.job_id, model.lease_token, {
    batch_id: "legacy-test",
    reserve_microusd: 1_000_000,
  });
  f.store.markExternalCallSent(model.job_id, model.lease_token);
  f.advance();
  f.store.recoverAttempts(() => false);
  expect(required(f.store.jobs(version.version_id)[2]).state).toBe("outcome_unknown");
  f.store.setPaused(false);
  expect(f.store.claim(model.job_id, { manual: false })).toBeNull();
  expect(f.store.claim(model.job_id, { manual: true })).toBeNull();
  f.store.close();
  const reopened = new LocalConsoleStore(f.options);
  cleanup.push(async () => reopened.close());
  expect(reopened.isPaused()).toBe(false);
  expect(required(reopened.jobs(version.version_id)[2]).state).toBe("outcome_unknown");
  reopened.retry(model.job_id);
  expect(reopened.claim(model.job_id, { manual: true })?.lease_token).not.toBe(model.lease_token);
  expect(() => reopened.finish(model.job_id, model.lease_token)).toThrow("stale_lease");
});

test("create-only result replay is a no-op; different content is persistent conflict", async () => {
  const f = await fixture();
  const version = await f.store.ingest(f.input);
  const job = required(f.store.jobs(version.version_id)[1]);
  const attempt = required(f.store.claim(job.job_id, { manual: true }));
  expect(f.store.finish(job.job_id, attempt.lease_token, { output: "first" })).toBe("succeeded");
  const eventCount = f.store.events().length;
  expect(f.store.finish(job.job_id, attempt.lease_token, { output: "first" })).toBe("duplicate");
  expect(f.store.events()).toHaveLength(eventCount);
  expect(f.store.finish(job.job_id, attempt.lease_token, { output: "different" })).toBe("conflict");
  expect(f.store.readResult(job.job_id)).toBeNull();
  expect(f.store.claim(job.job_id, { manual: true })).toBeNull();
  expect(() => f.store.retry(job.job_id)).toThrow("retry_not_allowed");
  expect(required(f.store.jobs(version.version_id)[2]).state).toBe("queued");
});

test("expired lease and unknown liveness cannot displace an active instance", async () => {
  const f = await fixture();
  const version = await f.store.ingest(f.input);
  const job = required(f.store.jobs(version.version_id)[1]);
  const attempt = required(f.store.claim(job.job_id, { manual: true }));
  const second = new LocalConsoleStore(f.options);
  cleanup.push(async () => second.close());
  f.advance();
  second.recoverAttempts(() => true);
  expect(second.attempts(job.job_id)).toEqual([attempt]);
  second.recoverAttempts(() => "unknown");
  expect(second.attempts(job.job_id)).toEqual([attempt]);
  expect(required(second.jobs(version.version_id)[1]).state).toBe("running");
  expect(second.claim(job.job_id, { manual: true })).toBeNull();
  expect(() => f.store.heartbeat(job.job_id, attempt.lease_token)).toThrow("stale_lease");
  second.recoverAttempts(() => false);
  const replacement = required(second.claim(job.job_id, { manual: true }));
  expect(replacement.worker_id).not.toBe(attempt.worker_id);
  expect(() =>
    f.store.saveValidatedReceipt(job.job_id, attempt.lease_token, {
      receipt_id: "late",
      input_hash: attempt.input_hash,
      output: "late",
      raw_receipt: "late fixture",
      validator: "fixture",
    }),
  ).toThrow("stale_lease");
});

test("graceful close retains worker ownership until recovery confirms that exact owner is dead", async () => {
  const f = await fixture();
  const version = await f.store.ingest(f.input);
  const jobs = f.store.jobs(version.version_id);
  const attempt = required(f.store.claim(required(jobs[1]).job_id, { manual: true }));
  f.store.finish(attempt.job_id, attempt.lease_token, { output: "fixture rule score" });
  const nextJob = required(jobs[2]);
  f.store.close();
  const reopened = new LocalConsoleStore(f.options);
  cleanup.push(async () => reopened.close());
  f.advance();
  for (const alive of [true, "unknown"] as const) {
    reopened.recoverAttempts((workerId, startup) => {
      expect(workerId).toBe(attempt.worker_id);
      expect(startup).toBe(attempt.startup_identity);
      return alive;
    });
    expect(() => reopened.claim(nextJob.job_id, { manual: true })).toThrow(
      "worker_instance_active",
    );
    expect(reopened.attempts(nextJob.job_id)).toEqual([]);
  }
  reopened.recoverAttempts((workerId, startup) => {
    expect(workerId).toBe(attempt.worker_id);
    expect(startup).toBe(attempt.startup_identity);
    return false;
  });
  const replacement = required(reopened.claim(nextJob.job_id, { manual: true }));
  expect(replacement.worker_id).not.toBe(attempt.worker_id);
  expect(replacement.startup_identity).not.toBe(attempt.startup_identity);
  expect(reopened.readResult(attempt.job_id)).toBe("fixture rule score");
});

test("interrupted publication never registers a document and missing/corrupt snapshots cannot appear readable", async () => {
  const f = await fixture();
  for (const point of ["before_rename", "after_rename"] as const) {
    await expect(
      f.store.ingest({
        ...f.input,
        checkpoint: (at) => {
          if (at === point) throw new Error("crash");
        },
      }),
    ).rejects.toThrow("crash");
    expect(f.store.versions()).toEqual([]);
  }
  const version = await f.store.ingest(f.input);
  const snapshot = JSON.parse(required(f.store.versions()[0]).snapshot_json) as {
    raw_path: string;
  };
  await rm(snapshot.raw_path);
  expect(f.store.readSource(version.version_id)).toBeNull();
  expect(required(f.store.versions()[0]).availability).toBe("unavailable");
  expect(
    f.store.claim(required(f.store.jobs(version.version_id)[1]).job_id, { manual: true }),
  ).toBeNull();
  expect(required(f.store.jobs(version.version_id)[1]).state).toBe("blocked");
});

test("logical stage keys include stable config and explicit processing revision; no title-based merging", async () => {
  const f = await fixture();
  const version = await f.store.ingest(f.input);
  const spec = {
    revision: "explicit-2",
    skill_version: "fixture/v2",
    prompt_version: "fixture/p1",
    config: { b: 2, a: 1 },
  };
  f.store.createProcessing(version.version_id, spec);
  f.store.createProcessing(version.version_id, { ...spec, config: { a: 1, b: 2 } });
  expect(f.store.jobs(version.version_id)).toHaveLength(14);
  expect(() =>
    f.store.createProcessing(version.version_id, { ...spec, prompt_version: "changed" }),
  ).toThrow("processing_revision_conflict");
  await f.store.ingest(f.input);
  expect(f.store.jobs(version.version_id)).toHaveLength(14);
  const other = path.join(f.source, "other.md");
  await writeFile(other, "# Synthetic source\n");
  const separate = await f.store.ingest({ locator: other, allowlist: [f.source] });
  expect(separate.canonical_id).not.toBe(version.canonical_id);
  expect(await f.store.ingest({ locator: other, allowlist: [f.source] })).toEqual(separate);
  await expect(f.store.ingest({ ...f.input, sourceKey: "different-source" })).rejects.toThrow(
    "locator_conflict",
  );
});

async function budgetFixture(max_calls = 12, max_usd = 5) {
  const f = await fixture();
  const version = await f.store.ingest(f.input);
  const jobs = f.store.jobs(version.version_id);
  const rule = required(f.store.claim(required(jobs[1]).job_id, { manual: true }));
  f.store.finish(rule.job_id, rule.lease_token, { output: "synthetic rule result" });
  const model = required(f.store.claim(required(jobs[2]).job_id, { manual: true }));
  f.store.createBudgetBatch({
    batch_id: "fixture-batch",
    job_ids: [model.job_id, required(jobs[3]).job_id],
    max_calls,
    max_usd,
  });
  return { ...f, version, model, batch: "fixture-batch" };
}
test("external sends require exact attempt reservations; duplicate reservations consume once across connections", async () => {
  const f = await budgetFixture();
  const second = new LocalConsoleStore(f.options);
  cleanup.push(async () => second.close());
  const a = f.model;
  expect(() => f.store.markExternalCallSent(a.job_id, a.lease_token)).toThrow(
    "budget_reservation_required",
  );
  const reserve = { batch_id: f.batch, reserve_microusd: 1_000_000 };
  expect(
    await Promise.all([
      Promise.resolve().then(() => f.store.reserveBudget(a.job_id, a.lease_token, reserve)),
      Promise.resolve().then(() => second.reserveBudget(a.job_id, a.lease_token, reserve)),
    ]),
  ).toEqual(["reserved", "duplicate"]);
  expect(() =>
    second.reserveBudget(a.job_id, a.lease_token, { ...reserve, reserve_microusd: 1 }),
  ).toThrow("budget_reservation_conflict");
  f.store.markExternalCallSent(a.job_id, a.lease_token);
  expect(() => f.store.markExternalCallSent(a.job_id, a.lease_token)).toThrow(
    "external_call_already_sent",
  );
  expect(f.store.budgetSummary(f.batch)).toMatchObject({
    calls_consumed: 1,
    reserved: 1,
    completed: 0,
    committed_microusd: 1_000_000,
    cost_basis: "estimated",
  });
});
test("exact call and dollar limits block the next attempt without marking it sent", async () => {
  for (const [calls, dollars, amount] of [
    [1, 5, 1],
    [12, 0.000001, 1],
    [12, 5, 1_000_000],
    [12, 5, 1],
  ] as const) {
    const f = await budgetFixture(calls, dollars);
    let a = f.model;
    const n = dollars === 5 && calls === 12 ? (amount === 1 ? 12 : 5) : 1;
    for (let i = 0; i < n; i++) {
      expect(
        f.store.reserveBudget(a.job_id, a.lease_token, {
          batch_id: f.batch,
          reserve_microusd: amount,
        }),
      ).toBe("reserved");
      f.store.markExternalCallSent(a.job_id, a.lease_token);
      f.store.fail(a.job_id, a.lease_token, "outcome_unknown", "unknown_outcome");
      f.store.retry(a.job_id);
      a = required(f.store.claim(a.job_id, { manual: true }));
    }
    expect(
      f.store.reserveBudget(a.job_id, a.lease_token, {
        batch_id: f.batch,
        reserve_microusd: amount,
      }),
    ).toBe("blocked_budget");
    expect(required(f.store.attempts(a.job_id).at(-1)).external_sent).toBe(0);
    expect(required(f.store.jobs(f.version.version_id)[2])).toMatchObject({
      state: "blocked",
      error_class: "blocked_budget",
    });
    expect(f.store.budgetSummary(f.batch)).toMatchObject({
      calls_consumed: n,
      blocked: 1,
      cost_basis: "unknown",
    });
    expect(() => f.store.markExternalCallSent(a.job_id, a.lease_token)).toThrow();
  }
});

function syntheticReceipt(a: { input_hash: string }) {
  return {
    receipt_id: "synthetic-provider-receipt",
    input_hash: a.input_hash,
    output: "synthetic validated semantic output",
    raw_receipt: "synthetic adapter receipt bytes (no Provider invoked)",
    validator: "fixture/semantic-v1",
  };
}
test("reported settlement and no-cost success persist atomically with receipt and recover without another call", async () => {
  for (const cost of [0, 250_001, null, 1_100_000]) {
    const f = await budgetFixture();
    const a = f.model;
    f.store.reserveBudget(a.job_id, a.lease_token, {
      batch_id: f.batch,
      reserve_microusd: 1_000_000,
    });
    f.store.markExternalCallSent(a.job_id, a.lease_token);
    const receipt = {
      ...syntheticReceipt(a),
      budget_cost:
        cost === null
          ? { cost_basis: "unknown" as const, cost_microusd: null }
          : { cost_basis: "reported" as const, cost_microusd: cost },
    };
    expect(f.store.saveValidatedReceipt(a.job_id, a.lease_token, receipt)).toBe("saved");
    expect(f.store.saveValidatedReceipt(a.job_id, a.lease_token, receipt)).toBe("duplicate");
    expect(() =>
      f.store.saveValidatedReceipt(a.job_id, a.lease_token, {
        ...receipt,
        budget_cost: { cost_basis: "reported", cost_microusd: 123 },
      }),
    ).toThrow("budget_settlement_conflict");
    const summary = f.store.budgetSummary(f.batch);
    expect(summary).toMatchObject({
      completed: 1,
      reserved: cost === null ? 1 : 0,
      calls_consumed: 1,
      committed_microusd: cost ?? 1_000_000,
      cost_basis: cost === null ? "estimated" : "reported",
    });
    expect(f.store.readResult(a.job_id)).toBeNull();
    f.store.close();
    const reopened = new LocalConsoleStore(f.options);
    cleanup.push(async () => reopened.close());
    reopened.recoverAttempts(() => false);
    expect(reopened.readResult(a.job_id)).toBe(receipt.output);
    expect(reopened.budgetSummary(f.batch)).toEqual(summary);
    expect(reopened.attempts(a.job_id)).toHaveLength(1);
    const curate = required(
      reopened.claim(required(reopened.jobs(f.version.version_id)[3]).job_id, { manual: true }),
    );
    expect(() => reopened.markExternalCallSent(curate.job_id, curate.lease_token)).toThrow(
      "budget_reservation_required",
    );
    reopened.reserveBudget(curate.job_id, curate.lease_token, {
      batch_id: f.batch,
      reserve_microusd: 1,
    });
    reopened.markExternalCallSent(curate.job_id, curate.lease_token);
  }
});
test("unknown outcome retains reservation over restart; explicit retry consumes a new call and fences stale cost", async () => {
  const f = await budgetFixture();
  const a = f.model;
  f.store.reserveBudget(a.job_id, a.lease_token, {
    batch_id: f.batch,
    reserve_microusd: 1_000_000,
  });
  f.store.markExternalCallSent(a.job_id, a.lease_token);
  f.store.close();
  const reopened = new LocalConsoleStore(f.options);
  cleanup.push(async () => reopened.close());
  reopened.recoverAttempts(() => false);
  expect(reopened.budgetSummary(f.batch)).toMatchObject({
    cost_basis: "unknown",
    reserved: 1,
    committed_microusd: 1_000_000,
  });
  expect(reopened.claim(a.job_id, { manual: true })).toBeNull();
  reopened.retry(a.job_id);
  const next = required(reopened.claim(a.job_id, { manual: true }));
  expect(next.attempt_id).not.toBe(a.attempt_id);
  expect(() => reopened.markExternalCallSent(next.job_id, next.lease_token)).toThrow(
    "budget_reservation_required",
  );
  expect(() =>
    reopened.reserveBudget(a.job_id, a.lease_token, { batch_id: f.batch, reserve_microusd: 1 }),
  ).toThrow("stale_lease");
  expect(() =>
    reopened.settleBudget(a.job_id, a.lease_token, {
      status: "outcome_unknown",
      error_class: "unknown_outcome",
      receipt_id: "late",
      raw_receipt: "synthetic late receipt",
      cost_basis: "reported",
      cost_microusd: 0,
    }),
  ).toThrow("stale_lease");
  reopened.reserveBudget(next.job_id, next.lease_token, {
    batch_id: f.batch,
    reserve_microusd: 1_000_000,
  });
  expect(reopened.budgetSummary(f.batch)).toMatchObject({
    calls_consumed: 2,
    reserved: 2,
    committed_microusd: 2_000_000,
    cost_basis: "unknown",
  });
});
test("unknown receipts without cost keep full reservation; reported failure consumes a call", async () => {
  for (const cost of [null, 13]) {
    const f = await budgetFixture();
    const a = f.model;
    f.store.reserveBudget(a.job_id, a.lease_token, {
      batch_id: f.batch,
      reserve_microusd: 1_000_000,
    });
    f.store.markExternalCallSent(a.job_id, a.lease_token);
    const outcome = {
      status: "outcome_unknown" as const,
      error_class: "unknown_outcome",
      receipt_id: "synthetic-error",
      raw_receipt: "synthetic adapter error",
      cost_basis: cost === null ? ("unknown" as const) : ("reported" as const),
      cost_microusd: cost,
    };
    expect(f.store.settleBudget(a.job_id, a.lease_token, outcome)).toBe("settled");
    expect(f.store.settleBudget(a.job_id, a.lease_token, outcome)).toBe("duplicate");
    f.store.fail(a.job_id, a.lease_token, "outcome_unknown", "unknown_outcome");
    expect(f.store.budgetSummary(f.batch)).toMatchObject({
      calls_consumed: 1,
      committed_microusd: cost ?? 1_000_000,
      cost_basis: cost === null ? "unknown" : "reported",
      completed: 0,
    });
  }
});
test("budget validations reject invalid limits, fractional microdollars, membership changes and untrusted costs", async () => {
  const f = await budgetFixture();
  const a = f.model;
  for (const max_calls of [0, 13, 1.5, NaN])
    expect(() =>
      f.store.createBudgetBatch({ batch_id: "bad", job_ids: [a.job_id], max_calls }),
    ).toThrow("invalid_budget_batch");
  for (const max_usd of [0, 5.000001, 0.0000001, Infinity, NaN])
    expect(() =>
      f.store.createBudgetBatch({ batch_id: "bad", job_ids: [a.job_id], max_calls: 12, max_usd }),
    ).toThrow("invalid_budget_batch");
  for (const reserve_microusd of [0, -1, 0.5, 1_000_001, NaN])
    expect(() =>
      f.store.reserveBudget(a.job_id, a.lease_token, { batch_id: f.batch, reserve_microusd }),
    ).toThrow("invalid_budget_reservation");
  expect(() =>
    f.store.reserveBudget(a.job_id, a.lease_token, { batch_id: "another", reserve_microusd: 1 }),
  ).toThrow("budget_batch_mismatch");
  expect(() =>
    f.store.createBudgetBatch({ batch_id: "another", job_ids: [a.job_id], max_calls: 12 }),
  ).toThrow();
  expect(() => f.store.budgetSummary("another")).toThrow("unknown_budget_batch");
  f.store.reserveBudget(a.job_id, a.lease_token, {
    batch_id: f.batch,
    reserve_microusd: 1_000_000,
  });
  expect(() => f.store.saveValidatedReceipt(a.job_id, a.lease_token, syntheticReceipt(a))).toThrow(
    "budget_reservation_required",
  );
  f.store.markExternalCallSent(a.job_id, a.lease_token);
  for (const cost of [-1, 0.5, Infinity, NaN, null])
    expect(() =>
      f.store.saveValidatedReceipt(a.job_id, a.lease_token, {
        ...syntheticReceipt(a),
        budget_cost: { cost_basis: "reported", cost_microusd: cost },
      }),
    ).toThrow("invalid_budget_receipt");
  expect(() =>
    f.store.saveValidatedReceipt(a.job_id, a.lease_token, {
      ...syntheticReceipt(a),
      budget_cost: { cost_basis: "unknown", cost_microusd: 0 },
    }),
  ).toThrow("invalid_budget_receipt");
  expect(f.store.budgetSummary(f.batch)).toMatchObject({
    completed: 0,
    committed_microusd: 1_000_000,
  });
  expect(required(f.store.attempts(a.job_id)[0]).receipt_id).toBeNull();
});
test("reservation, sent marker, settlement, blocking and events roll back together on write failure", async () => {
  const f = await budgetFixture(1);
  const a = f.model;
  const db = new Database(f.database);
  cleanup.push(async () => db.close());
  const inject = () =>
    db.run(
      "CREATE TRIGGER fixture_budget_abort BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'budget rollback'); END",
    );
  const clear = () => db.run("DROP TRIGGER fixture_budget_abort");
  const initial = f.store.budgetSummary(f.batch);
  const events = f.store.events();
  inject();
  expect(() =>
    f.store.reserveBudget(a.job_id, a.lease_token, {
      batch_id: f.batch,
      reserve_microusd: 1_000_000,
    }),
  ).toThrow("budget rollback");
  expect(f.store.budgetSummary(f.batch)).toEqual(initial);
  expect(f.store.events()).toEqual(events);
  clear();
  f.store.reserveBudget(a.job_id, a.lease_token, {
    batch_id: f.batch,
    reserve_microusd: 1_000_000,
  });
  inject();
  expect(() => f.store.markExternalCallSent(a.job_id, a.lease_token)).toThrow("budget rollback");
  expect(required(f.store.attempts(a.job_id)[0]).external_sent).toBe(0);
  clear();
  f.store.markExternalCallSent(a.job_id, a.lease_token);
  inject();
  expect(() =>
    f.store.saveValidatedReceipt(a.job_id, a.lease_token, {
      ...syntheticReceipt(a),
      budget_cost: { cost_basis: "reported", cost_microusd: 1 },
    }),
  ).toThrow("budget rollback");
  expect(f.store.budgetSummary(f.batch)).toMatchObject({
    completed: 0,
    committed_microusd: 1_000_000,
  });
  expect(required(f.store.attempts(a.job_id)[0]).receipt_id).toBeNull();
  expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM receipts").get()?.n).toBe(0);
  clear();
  f.store.fail(a.job_id, a.lease_token, "outcome_unknown", "unknown_outcome");
  f.store.retry(a.job_id);
  const next = required(f.store.claim(a.job_id, { manual: true }));
  inject();
  expect(() =>
    f.store.reserveBudget(next.job_id, next.lease_token, {
      batch_id: f.batch,
      reserve_microusd: 1,
    }),
  ).toThrow("budget rollback");
  expect(required(f.store.jobs(f.version.version_id)[2]).state).toBe("running");
  clear();
});
test("separate processes racing the same reservation consume one durable call", async () => {
  const f = await budgetFixture();
  const a = f.model;
  const code = `import {LocalConsoleStore} from ${JSON.stringify(path.resolve("src/local-console/store.ts"))};
    const s = new LocalConsoleStore(${JSON.stringify({ path: f.database, snapshots: f.snapshots })});
    console.log(s.reserveBudget(${JSON.stringify(a.job_id)}, ${JSON.stringify(a.lease_token)}, {batch_id: "fixture-batch", reserve_microusd: 1})); s.close();`;
  // Use the fixture clock in both child processes; these execute local storage only.
  const childCode = code.replace(
    '"snapshots":',
    '"now": () => Date.parse("2026-09-06T00:00:00Z"), "snapshots":',
  );
  const children = [0, 1].map(() =>
    Bun.spawn([process.execPath, "-e", childCode], { stdout: "pipe", stderr: "pipe" }),
  );
  const results = await Promise.all(
    children.map(async (child) => ({
      code: await child.exited,
      output: (await new Response(child.stdout).text()).trim(),
      error: await new Response(child.stderr).text(),
    })),
  );
  expect(results.map((r) => r.error)).toEqual(["", ""]);
  expect(results.map((r) => r.code)).toEqual([0, 0]);
  expect(results.map((r) => r.output).sort()).toEqual(["duplicate", "reserved"]);
  expect(f.store.budgetSummary(f.batch)).toMatchObject({
    calls_consumed: 1,
    committed_microusd: 1,
  });
});

// Frozen schema-v1 DDL, predating budget tables. No live database or private data.
const schemaV1 = `CREATE TABLE documents (canonical_id TEXT PRIMARY KEY, source_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL) STRICT;
        CREATE TABLE locators (locator TEXT PRIMARY KEY, canonical_id TEXT NOT NULL REFERENCES documents(canonical_id)) STRICT;
        CREATE TABLE versions (version_id TEXT PRIMARY KEY, canonical_id TEXT NOT NULL REFERENCES documents(canonical_id), raw_sha256 TEXT NOT NULL CHECK(length(raw_sha256)=64), snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)), availability TEXT NOT NULL CHECK(availability IN ('available','unavailable')), UNIQUE(canonical_id, raw_sha256), UNIQUE(version_id, canonical_id)) STRICT;
        CREATE TABLE jobs (job_id TEXT PRIMARY KEY, canonical_id TEXT NOT NULL, version_id TEXT NOT NULL, processing_revision TEXT NOT NULL, stage TEXT NOT NULL CHECK(stage IN ('snapshot','rule_score','semantic_score','curate','validate_quotes','commit_result','export')), stage_index INTEGER NOT NULL CHECK(stage_index BETWEEN 0 AND 6), skill_version TEXT NOT NULL, prompt_version TEXT NOT NULL, config_hash TEXT NOT NULL CHECK(length(config_hash)=64), state TEXT NOT NULL CHECK(state IN ('queued','running','succeeded','failed','blocked','interrupted','outcome_unknown','conflict')), updated_at INTEGER NOT NULL, next_retry_at INTEGER, error_class TEXT, latest_attempt TEXT REFERENCES attempts(attempt_id), UNIQUE(version_id, processing_revision, stage), FOREIGN KEY(version_id, canonical_id) REFERENCES versions(version_id, canonical_id)) STRICT;
        CREATE TABLE attempts (attempt_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(job_id), worker_id TEXT NOT NULL, startup_identity TEXT NOT NULL, lease_token TEXT NOT NULL UNIQUE, lease_until INTEGER NOT NULL, heartbeat INTEGER NOT NULL, input_hash TEXT NOT NULL CHECK(length(input_hash)=64), output_hash TEXT CHECK(output_hash IS NULL OR length(output_hash)=64), receipt_id TEXT REFERENCES receipts(receipt_id), external_sent INTEGER NOT NULL CHECK(external_sent IN (0,1))) STRICT;
        CREATE TABLE receipts (receipt_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(job_id), input_hash TEXT NOT NULL, output TEXT NOT NULL, output_hash TEXT NOT NULL, raw_receipt TEXT NOT NULL, raw_hash TEXT NOT NULL, validator TEXT NOT NULL) STRICT;
        CREATE TABLE results (job_id TEXT PRIMARY KEY REFERENCES jobs(job_id), output TEXT NOT NULL, output_hash TEXT NOT NULL) STRICT;
        CREATE TABLE control (singleton INTEGER PRIMARY KEY CHECK(singleton=1), pause_intent INTEGER NOT NULL CHECK(pause_intent IN (0,1))) STRICT;
        CREATE TABLE worker (singleton INTEGER PRIMARY KEY CHECK(singleton=1), worker_id TEXT NOT NULL, startup_identity TEXT NOT NULL) STRICT;
        CREATE TABLE events (offset INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, idempotency_key TEXT NOT NULL UNIQUE, event_json TEXT NOT NULL CHECK(json_valid(event_json)), CHECK(json_extract(event_json,'$.offset')=offset), CHECK(json_extract(event_json,'$.event_id')=event_id), CHECK(json_extract(event_json,'$.idempotency_key')=idempotency_key)) STRICT;
        CREATE TRIGGER events_contiguous BEFORE INSERT ON events WHEN NEW.offset != (SELECT COALESCE(MAX(offset),0)+1 FROM events) BEGIN SELECT RAISE(ABORT,'event offset must be contiguous'); END;
        CREATE TRIGGER events_reject_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'events are append-only'); END;
        CREATE TRIGGER events_reject_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'events are append-only'); END;
        CREATE TRIGGER receipts_reject_update BEFORE UPDATE ON receipts BEGIN SELECT RAISE(ABORT,'receipts are append-only'); END;
        CREATE TRIGGER receipts_reject_delete BEFORE DELETE ON receipts BEGIN SELECT RAISE(ABORT,'receipts are append-only'); END;
        CREATE TRIGGER results_reject_update BEFORE UPDATE ON results BEGIN SELECT RAISE(ABORT,'results are create-only'); END;
        CREATE TRIGGER results_reject_delete BEFORE DELETE ON results BEGIN SELECT RAISE(ABORT,'results are create-only'); END;
        INSERT INTO control VALUES (1, 1);
        PRAGMA application_id = 1329744972;
        PRAGMA user_version = 1;
      `;

test("atomic v1-to-v4 migration preserves original rows, receipts, results and pause; failed migration stays v1", async () => {
  const f = await fixture();
  const version = await f.store.ingest(f.input);
  const a = required(
    f.store.claim(required(f.store.jobs(version.version_id)[1]).job_id, { manual: true }),
  );
  f.store.saveValidatedReceipt(a.job_id, a.lease_token, {
    ...syntheticReceipt(a),
    validator: "fixture/deterministic",
  });
  f.store.finish(a.job_id, a.lease_token);
  const original = new Database(f.database);
  const legacyPath = path.join(f.root, "legacy.sqlite");
  const legacy = new Database(legacyPath);
  legacy.run(schemaV1);
  // Populate a frozen v1 schema with only synthetic rows, including append-only receipts.
  legacy.run("DELETE FROM control");
  const tables = [
    "documents",
    "locators",
    "versions",
    "jobs",
    "attempts",
    "receipts",
    "results",
    "control",
    "worker",
    "events",
  ];
  const before: Record<string, unknown[]> = {};
  for (const table of tables) {
    const rows = original
      .query<Record<string, string | number | null>, []>(`SELECT * FROM ${table}`)
      .all();
    before[table] = rows;
    for (const row of rows)
      legacy.run(
        `INSERT INTO ${table} VALUES (${Object.keys(row)
          .map(() => "?")
          .join(",")})`,
        Object.values(row),
      );
  }
  original.close();
  legacy.run(
    "CREATE TRIGGER fixture_migration_abort BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'migration rollback'); END",
  );
  const options = { ...f.options, path: legacyPath };
  expect(() => new LocalConsoleStore(options)).toThrow("migration rollback");
  expect(
    legacy.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version,
  ).toBe(1);
  expect(
    legacy
      .query(
        "SELECT name FROM sqlite_master WHERE name LIKE 'budget_%' OR name = 'attempts_budget_identity'",
      )
      .all(),
  ).toEqual([]);
  for (const table of tables)
    expect(legacy.query(`SELECT * FROM ${table}`).all()).toEqual(required(before[table]));
  legacy.run("DROP TRIGGER fixture_migration_abort");
  const migrated = new LocalConsoleStore(options);
  cleanup.push(async () => migrated.close());
  expect(
    legacy.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version,
  ).toBe(4);
  for (const table of tables.filter((t) => t !== "events"))
    expect(legacy.query(`SELECT * FROM ${table}`).all()).toEqual(required(before[table]));
  expect(migrated.events().slice(0, -3)).toEqual(f.store.events());
  expect(migrated.isPaused()).toBe(true);
  expect(migrated.readResult(a.job_id)).toBe(syntheticReceipt(a).output);
  expect(migrated.readSource(version.version_id)).toEqual(await readFile(f.locator));
  migrated.close();
  const again = new LocalConsoleStore(options);
  cleanup.push(async () => again.close());
  expect(again.events()).toHaveLength(f.store.events().length + 3);
  expect(legacy.query("PRAGMA foreign_key_check").all()).toEqual([]);
  legacy.close();
});
test("unknown schema versions and foreign application IDs are rejected without migration", async () => {
  for (const [version, app] of [
    [5, 1329744972],
    [1, 1],
    [2, 1],
  ]) {
    const f = await fixture();
    f.store.close();
    const db = new Database(f.database);
    db.run(`PRAGMA user_version = ${version}`);
    db.run(`PRAGMA application_id = ${app}`);
    expect(() => new LocalConsoleStore(f.options)).toThrow("unsupported_store_schema");
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(
      version,
    );
    db.close();
  }
});

test("a trustworthy failed receipt settles actual cost and permits a fresh explicitly retried attempt", async () => {
  const f = await budgetFixture();
  const a = f.model;
  f.store.reserveBudget(a.job_id, a.lease_token, {
    batch_id: f.batch,
    reserve_microusd: 1_000_000,
  });
  f.store.markExternalCallSent(a.job_id, a.lease_token);
  f.store.settleBudget(a.job_id, a.lease_token, {
    status: "failed",
    error_class: "quota_exceeded",
    receipt_id: "synthetic-known-failure",
    raw_receipt: "synthetic adapter known failure",
    cost_basis: "reported",
    cost_microusd: 123,
  });
  f.store.fail(a.job_id, a.lease_token, "failed", "quota_exceeded");
  expect(required(f.store.jobs(f.version.version_id)[2])).toMatchObject({
    state: "failed",
    error_class: "quota_exceeded",
  });
  expect(f.store.budgetSummary(f.batch)).toMatchObject({
    calls_consumed: 1,
    committed_microusd: 123,
    cost_basis: "reported",
    completed: 0,
  });
  f.store.retry(a.job_id);
  const next = required(f.store.claim(a.job_id, { manual: true }));
  expect(next.attempt_id).not.toBe(a.attempt_id);
  f.store.reserveBudget(next.job_id, next.lease_token, {
    batch_id: f.batch,
    reserve_microusd: 1_000_000,
  });
  expect(f.store.budgetSummary(f.batch)).toMatchObject({
    calls_consumed: 2,
    committed_microusd: 1_000_123,
  });
});

test("0/C title diagnostic leaves the identical source and semantic stage eligible", async () => {
  for (const title of ["架构研究", "一图读懂架构研究"]) {
    const f = await fixture();
    const body = "系统架构数据性能".repeat(1000);
    await writeFile(f.locator, body);
    const version = await f.store.ingest(f.input);
    const input = {
      source_text: body,
      question: "如何恢复系统？",
      version_id: version.version_id,
      skill_version: "fixture",
      prompt_version: "fixture",
      source_completeness: "complete" as const,
    };
    const prompt = buildSemanticPrompt(input);
    const diagnostic = analyzeArticle(title, body, "technology");
    expect(diagnostic.fast_rejected).toBe(title.includes("一图读懂"));
    const rule = required(
      f.store.claim(required(f.store.jobs(version.version_id)[1]).job_id, { manual: true }),
    );
    f.store.finish(rule.job_id, rule.lease_token, { output: JSON.stringify(diagnostic) });
    expect(
      f.store.claim(required(f.store.jobs(version.version_id)[2]).job_id, { manual: true }),
    ).not.toBeNull();
    expect(f.store.readSource(version.version_id)?.toString()).toBe(body);
    expect(buildSemanticPrompt(input)).toBe(prompt);
  }
});

function syntheticFailure(cost: number | null = 123) {
  return {
    status: "failed" as const,
    error_class: "quota_exceeded",
    receipt_id: "synthetic-known-failure",
    raw_receipt: "synthetic adapter known failure",
    cost_basis: cost === null ? ("unknown" as const) : ("reported" as const),
    cost_microusd: cost,
  };
}

test("known failure settlement survives the crash before fail without completing output or downstream stages", async () => {
  for (const cost of [null, 0, 123]) {
    const f = await budgetFixture();
    const a = f.model;
    const outcome = syntheticFailure(cost);
    f.store.reserveBudget(a.job_id, a.lease_token, {
      batch_id: f.batch,
      reserve_microusd: 1_000_000,
    });
    f.store.markExternalCallSent(a.job_id, a.lease_token);
    f.store.settleBudget(a.job_id, a.lease_token, outcome);
    const summary = f.store.budgetSummary(f.batch);
    const db = new Database(f.database);
    cleanup.push(async () => db.close());
    const settlement = db.query("SELECT * FROM budget_settlements").all();
    const reservation = db.query("SELECT * FROM budget_reservations").all();
    expect(() => f.store.finish(a.job_id, a.lease_token)).toThrow("validated_receipt_required");
    expect(f.store.readResult(a.job_id)).toBeNull();
    f.store.close(); // Crash window: durable settlement, no fail() or output receipt.
    const reopened = new LocalConsoleStore(f.options);
    cleanup.push(async () => reopened.close());
    const events = reopened.events();
    f.advance();
    for (const liveness of [true, "unknown"] as const) {
      reopened.recoverAttempts(() => liveness);
      expect(reopened.events()).toEqual(events);
      expect(required(reopened.attempts(a.job_id)[0]).lease_token).toBe(a.lease_token);
    }
    reopened.recoverAttempts((worker, startup) => {
      expect([worker, startup]).toEqual([a.worker_id, a.startup_identity]);
      return false;
    });
    expect(required(reopened.jobs(f.version.version_id)[2])).toMatchObject({
      state: "failed",
      error_class: "quota_exceeded",
      latest_attempt: a.attempt_id,
      next_retry_at: null,
    });
    expect(reopened.budgetSummary(f.batch)).toEqual(summary);
    expect(summary).toMatchObject({
      calls_consumed: 1,
      completed: 0,
      reserved: cost === null ? 1 : 0,
      committed_microusd: cost ?? 1_000_000,
      cost_basis: cost === null ? "estimated" : "reported",
    });
    expect(required(reopened.attempts(a.job_id)[0])).toMatchObject({
      receipt_id: null,
      output_hash: null,
      external_sent: 1,
      lease_until: 0,
    });
    expect(db.query("SELECT * FROM receipts WHERE job_id = ?").all(a.job_id)).toEqual([]);
    expect(db.query("SELECT * FROM results WHERE job_id = ?").all(a.job_id)).toEqual([]);
    for (const job of reopened.jobs(f.version.version_id).slice(3)) {
      expect(job.state).toBe("queued");
      expect(reopened.claim(job.job_id, { manual: true })).toBeNull();
      expect(reopened.readResult(job.job_id)).toBeNull();
    }
    expect(reopened.claim(a.job_id, { manual: false })).toBeNull();
    expect(reopened.claim(a.job_id, { manual: true })).toBeNull();
    const recoveredEvents = reopened.events();
    reopened.recoverAttempts(() => false);
    expect(reopened.events()).toEqual(recoveredEvents);
    reopened.close();
    const again = new LocalConsoleStore(f.options);
    cleanup.push(async () => again.close());
    again.recoverAttempts(() => false);
    expect(again.events()).toEqual(recoveredEvents);
    expect(required(again.jobs(f.version.version_id)[2]).error_class).toBe("quota_exceeded");
    again.retry(a.job_id);
    const next = required(again.claim(a.job_id, { manual: true }));
    expect(next.attempt_id).not.toBe(a.attempt_id);
    expect(() => again.markExternalCallSent(next.job_id, next.lease_token)).toThrow(
      "budget_reservation_required",
    );
    expect(() => again.settleBudget(a.job_id, a.lease_token, outcome)).toThrow("stale_lease");
    expect(() => again.fail(a.job_id, a.lease_token, "failed", "auth_required")).toThrow(
      "stale_lease",
    );
    again.reserveBudget(next.job_id, next.lease_token, {
      batch_id: f.batch,
      reserve_microusd: 1_000_000,
    });
    expect(again.budgetSummary(f.batch)).toMatchObject({
      calls_consumed: 2,
      committed_microusd: (cost ?? 1_000_000) + 1_000_000,
    });
    expect(db.query("SELECT * FROM budget_settlements").all()).toEqual(settlement);
    expect(
      db.query("SELECT * FROM budget_reservations WHERE attempt_id = ?").all(a.attempt_id),
    ).toEqual(reservation);
    expect(() => db.run("UPDATE budget_settlements SET cost_microusd = 1")).toThrow("append-only");
    expect(() => db.run("DELETE FROM budget_settlements")).toThrow("append-only");
    expect(db.query("SELECT * FROM budget_settlements").all()).toEqual(settlement);
  }
});

test("known failure error and receipt conflicts leave settlement, cost and events unchanged", async () => {
  const f = await budgetFixture();
  const a = f.model;
  const outcome = syntheticFailure();
  f.store.reserveBudget(a.job_id, a.lease_token, {
    batch_id: f.batch,
    reserve_microusd: 1_000_000,
  });
  f.store.markExternalCallSent(a.job_id, a.lease_token);
  f.store.settleBudget(a.job_id, a.lease_token, outcome);
  const db = new Database(f.database);
  cleanup.push(async () => db.close());
  const saved = db
    .query<{ receipt_json: string; raw_receipt: string }, []>(
      "SELECT receipt_json, raw_receipt FROM budget_settlements",
    )
    .all();
  expect(JSON.parse(required(saved[0]).receipt_json)).toMatchObject({
    status: "failed",
    error_class: "quota_exceeded",
    cost_microusd: 123,
  });
  expect(required(saved[0]).raw_receipt).toBe(outcome.raw_receipt);
  const events = f.store.events();
  const summary = f.store.budgetSummary(f.batch);
  expect(f.store.settleBudget(a.job_id, a.lease_token, outcome)).toBe("duplicate");
  for (const change of [
    { error_class: "auth_required" },
    { cost_microusd: 1 },
    { receipt_id: "different" },
    { raw_receipt: "different synthetic bytes" },
    { status: "outcome_unknown" as const, error_class: "timeout" },
  ]) {
    expect(() => f.store.settleBudget(a.job_id, a.lease_token, { ...outcome, ...change })).toThrow(
      "budget_settlement_conflict",
    );
  }
  expect(() => f.store.fail(a.job_id, a.lease_token, "failed", "auth_required")).toThrow(
    "budget_settlement_conflict",
  );
  expect(() => f.store.fail(a.job_id, a.lease_token, "outcome_unknown", "unknown_outcome")).toThrow(
    "budget_settlement_conflict",
  );
  expect(() => f.store.saveValidatedReceipt(a.job_id, a.lease_token, syntheticReceipt(a))).toThrow(
    "budget_settlement_conflict",
  );
  expect(f.store.events()).toEqual(events);
  expect(f.store.budgetSummary(f.batch)).toEqual(summary);
  expect(required(f.store.jobs(f.version.version_id)[2]).state).toBe("running");
  expect(db.query("SELECT receipt_json, raw_receipt FROM budget_settlements").all()).toEqual(saved);
  f.store.fail(a.job_id, a.lease_token, "failed", "quota_exceeded");
  expect(required(f.store.jobs(f.version.version_id)[2])).toMatchObject({
    state: "failed",
    error_class: "quota_exceeded",
  });
});

test("failure settlement requires a sent reservation and a bounded sanitized error class", async () => {
  const f = await budgetFixture();
  const a = f.model;
  const outcome = syntheticFailure();
  const empty = f.store.budgetSummary(f.batch);
  const events = f.store.events();
  expect(() => f.store.settleBudget(a.job_id, a.lease_token, outcome)).toThrow(
    "budget_reservation_required",
  );
  expect(f.store.budgetSummary(f.batch)).toEqual(empty);
  expect(f.store.events()).toEqual(events);
  f.store.reserveBudget(a.job_id, a.lease_token, {
    batch_id: f.batch,
    reserve_microusd: 1_000_000,
  });
  expect(() => f.store.settleBudget(a.job_id, a.lease_token, outcome)).toThrow(
    "budget_reservation_required",
  );
  f.store.markExternalCallSent(a.job_id, a.lease_token);
  const sentEvents = f.store.events();
  const reserved = f.store.budgetSummary(f.batch);
  for (const error_class of [
    undefined,
    null,
    1,
    "",
    " ",
    " quota_exceeded",
    "quota_exceeded\n",
    "Provider error: private text",
    "a".repeat(65),
    "timeout",
    "unknown_outcome",
  ]) {
    expect(() =>
      f.store.settleBudget(a.job_id, a.lease_token, {
        ...outcome,
        error_class: error_class as string,
      }),
    ).toThrow("invalid_budget_receipt");
  }
  expect(() =>
    f.store.settleBudget(a.job_id, a.lease_token, {
      ...outcome,
      status: "outcome_unknown",
      error_class: "quota_exceeded",
    }),
  ).toThrow("invalid_budget_receipt");
  expect(f.store.budgetSummary(f.batch)).toEqual(reserved);
  expect(f.store.events()).toEqual(sentEvents);
  expect(
    f.store.settleBudget(a.job_id, a.lease_token, { ...outcome, error_class: "a".repeat(64) }),
  ).toBe("settled");
});

test("untouched batch stays unknown over restart and unsent recovery consumes no reservation", async () => {
  const f = await budgetFixture();
  const a = f.model;
  const empty = f.store.budgetSummary(f.batch);
  expect(empty).toMatchObject({
    cost_basis: "unknown",
    calls_consumed: 0,
    completed: 0,
    reserved: 0,
    committed_microusd: 0,
  });
  f.store.close();
  const reopened = new LocalConsoleStore(f.options);
  cleanup.push(async () => reopened.close());
  reopened.recoverAttempts(() => false);
  expect(reopened.budgetSummary(f.batch)).toEqual(empty);
  expect(required(reopened.jobs(f.version.version_id)[2])).toMatchObject({
    state: "interrupted",
    error_class: "worker_interrupted",
  });
  expect(() => reopened.settleBudget(a.job_id, a.lease_token, syntheticFailure())).toThrow(
    "stale_lease",
  );
  const next = required(reopened.claim(a.job_id, { manual: true }));
  expect(() => reopened.settleBudget(next.job_id, next.lease_token, syntheticFailure())).toThrow(
    "budget_reservation_required",
  );
  expect(reopened.budgetSummary(f.batch)).toEqual(empty);
});

test("trusted unknown-outcome classes survive settlement-only recovery without creating output", async () => {
  for (const error_class of ["timeout", "unknown_outcome"]) {
    const f = await budgetFixture();
    const a = f.model;
    f.store.reserveBudget(a.job_id, a.lease_token, {
      batch_id: f.batch,
      reserve_microusd: 1_000_000,
    });
    f.store.markExternalCallSent(a.job_id, a.lease_token);
    f.store.settleBudget(a.job_id, a.lease_token, {
      ...syntheticFailure(null),
      status: "outcome_unknown",
      error_class,
    });
    f.store.close();
    const reopened = new LocalConsoleStore(f.options);
    cleanup.push(async () => reopened.close());
    reopened.recoverAttempts(() => false);
    expect(required(reopened.jobs(f.version.version_id)[2])).toMatchObject({
      state: "outcome_unknown",
      error_class,
    });
    expect(reopened.budgetSummary(f.batch)).toMatchObject({
      cost_basis: "unknown",
      calls_consumed: 1,
      committed_microusd: 1_000_000,
      completed: 0,
    });
    expect(reopened.readResult(a.job_id)).toBeNull();
  }
});

test("failure settlement, fail and recovery roll back with their events", async () => {
  const f = await budgetFixture();
  const a = f.model;
  f.store.reserveBudget(a.job_id, a.lease_token, {
    batch_id: f.batch,
    reserve_microusd: 1_000_000,
  });
  f.store.markExternalCallSent(a.job_id, a.lease_token);
  const db = new Database(f.database);
  cleanup.push(async () => db.close());
  const inject = () =>
    db.run(
      "CREATE TRIGGER fixture_failure_abort BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'failure rollback'); END",
    );
  const clear = () => db.run("DROP TRIGGER fixture_failure_abort");
  const before = () => ({
    events: f.store.events(),
    jobs: f.store.jobs(f.version.version_id),
    attempts: f.store.attempts(a.job_id),
    settlements: db.query("SELECT * FROM budget_settlements").all(),
    reservations: db.query("SELECT * FROM budget_reservations").all(),
    owner: db.query("SELECT * FROM worker").all(),
  });
  const initial = before();
  inject();
  expect(() => f.store.settleBudget(a.job_id, a.lease_token, syntheticFailure())).toThrow(
    "failure rollback",
  );
  expect(before()).toEqual(initial);
  clear();
  f.store.settleBudget(a.job_id, a.lease_token, syntheticFailure());
  const settled = before();
  inject();
  expect(() => f.store.fail(a.job_id, a.lease_token, "failed", "quota_exceeded")).toThrow(
    "failure rollback",
  );
  expect(before()).toEqual(settled);
  expect(() => f.store.recoverAttempts(() => false)).toThrow("failure rollback");
  expect(before()).toEqual(settled);
  clear();
  f.store.recoverAttempts(() => false);
  expect(required(f.store.jobs(f.version.version_id)[2])).toMatchObject({
    state: "failed",
    error_class: "quota_exceeded",
  });
});

test("pipeline batch replay is exact, rejects changed membership/limits, and snapshot reads stay registered", async () => {
  const f = await fixture();
  const id = await f.store.ingest(f.input);
  const input = {
    batch_id: "batch_pipeline",
    job_ids: f.store
      .jobs(id.version_id)
      .filter((j) => ["semantic_score", "curate"].includes(j.stage))
      .map((j) => j.job_id),
    max_calls: 12,
    max_usd: 5,
  };
  f.store.ensureBudgetBatch(input);
  const events = f.store.events().length;
  f.store.ensureBudgetBatch({ ...input, job_ids: [...input.job_ids].reverse() });
  expect(f.store.events()).toHaveLength(events);
  expect(() => f.store.ensureBudgetBatch({ ...input, max_calls: 11 })).toThrow(
    "budget_batch_conflict",
  );
  expect(() =>
    f.store.ensureBudgetBatch({ ...input, job_ids: [required(input.job_ids[0])] }),
  ).toThrow("budget_batch_conflict");
  expect(() => f.store.ensureBudgetBatch({ ...input, batch_id: "../bad" })).toThrow();
  expect(f.store.snapshot(id.version_id).bytes).toEqual(await readFile(f.locator));
  expect(() => f.store.snapshot(f.locator)).toThrow();
  expect(() => f.store.resolveArtifact(id.canonical_id)).toThrow("artifact_unavailable");
});

test("positive no-dispatch evidence releases only the fenced pending reservation without a receipt", async () => {
  const f = await fixture();
  const id = await f.store.ingest(f.input);
  const rule = required(f.store.jobs(id.version_id).find((j) => j.stage === "rule_score"));
  const ruleAttempt = required(f.store.claim(rule.job_id, { manual: true }));
  f.store.finish(rule.job_id, ruleAttempt.lease_token, { output: "rule" });
  const job = required(f.store.jobs(id.version_id).find((j) => j.stage === "semantic_score"));
  f.store.ensureBudgetBatch({ batch_id: "no_dispatch", job_ids: [job.job_id], max_calls: 1 });
  const attempt = required(f.store.claim(job.job_id, { manual: true }));
  f.store.reserveBudget(job.job_id, attempt.lease_token, {
    batch_id: "no_dispatch",
    reserve_microusd: 1000000,
  });
  f.store.markExternalCallSent(job.job_id, attempt.lease_token);
  expect(() => f.store.blockUndispatched(job.job_id, "stale", "dependency_unavailable")).toThrow(
    "stale_lease",
  );
  f.store.blockUndispatched(job.job_id, attempt.lease_token, "dependency_unavailable");
  expect(f.store.budgetSummary("no_dispatch").calls_consumed).toBe(0);
  expect(f.store.budgetSummary("no_dispatch").committed_microusd).toBe(0);
  expect(f.store.attempts(job.job_id)[0]?.receipt_id).toBeNull();
  expect(f.store.attempts(job.job_id)[0]?.external_sent).toBe(0);
  expect(f.store.jobs(id.version_id).find((j) => j.job_id === job.job_id)?.state).toBe("blocked");
});

test("v3 owner records require actual text, bind sources and preserve exact append-only replay", async () => {
  const f = await fixture();
  const ids = await f.store.ingest(f.input);
  const input = {
    idempotency_key: "owner-one",
    ...ids,
    artifact_id: null,
    question: "What does this source support?",
    text: "I need further evidence.",
    decision: "defer",
    reason: "The source is incomplete.",
    ai_proposal: { author: "ai" as const, text: "A separate suggestion." },
  };
  const saved = f.store.saveJudgment(input);
  expect(saved.author).toBe("owner");
  expect(saved.text).toBe(input.text);
  expect(f.store.saveJudgment(input)).toEqual(saved);
  expect(() => f.store.saveJudgment({ ...input, text: "changed" })).toThrow("idempotency_conflict");
  expect(() => f.store.saveJudgment({ ...input, text: " " })).toThrow();
  expect(() => f.store.saveJudgment({ ...input, canonical_id: `cnt_${"0".repeat(26)}` })).toThrow();
  expect(() => f.store.saveJudgment({ ...input, author: "ai" } as typeof input)).toThrow();
  const wiki = {
    idempotency_key: "wiki-one",
    question: input.question,
    text: "The evidence remains incomplete.",
    source_version_ids: [ids.version_id],
    claim_references: [],
    previous_revision_id: null,
    change_reason: "Initial synthesis",
    dispute_scope: "All conclusions remain provisional.",
  };
  const first = f.store.saveWikiRevision(wiki);
  const second = f.store.saveWikiRevision({
    ...wiki,
    idempotency_key: "wiki-two",
    previous_revision_id: first.revision_id,
    text: "Additional review is needed.",
  });
  expect(f.store.saveWikiRevision(wiki)).toEqual(first);
  expect(second.previous_revision_id).toBe(first.revision_id);
  expect(() => f.store.saveWikiRevision({ ...wiki, idempotency_key: "wiki-three" })).toThrow(
    "revision_conflict",
  );
  expect(() => f.store.saveWikiRevision({ ...wiki, text: "different" })).toThrow(
    "idempotency_conflict",
  );
  const db = new Database(f.database);
  try {
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(
      4,
    );
    for (const table of ["owner_judgments", "wiki_revisions"]) {
      expect(() => db.run(`DELETE FROM ${table}`)).toThrow("append-only");
      expect(() => db.run(`UPDATE ${table} SET author='owner'`)).toThrow("append-only");
      // SQLite REPLACE can bypass delete triggers on a separate connection.
      expect(() => db.run(`INSERT OR REPLACE INTO ${table} SELECT * FROM ${table}`)).toThrow(
        "append-only",
      );
    }
  } finally {
    db.close();
  }
  f.store.close();
  const reopened = new LocalConsoleStore(f.options);
  cleanup.push(async () => reopened.close());
  expect(reopened.readJudgment(saved.judgment_id)).toEqual(saved);
  expect(reopened.readWikiRevision(second.revision_id)).toEqual(second);
  expect(JSON.stringify(reopened.listJobs())).not.toContain(f.root);
});

test("safe job projections redact path-bearing adapter metadata and never return attempt credentials", async () => {
  const f = await fixture();
  const ids = await f.store.ingest(f.input);
  f.store.createProcessing(ids.version_id, {
    revision: "safe-projection",
    skill_version: f.locator,
    prompt_version: "credential=synthetic-secret",
    config: {},
  });
  const job = required(
    f.store
      .jobs(ids.version_id)
      .find((j) => j.processing_revision === "safe-projection" && j.stage === "rule_score"),
  );
  const attempt = required(f.store.claim(job.job_id, { manual: true }));
  f.store.fail(job.job_id, attempt.lease_token, "failed", f.locator);
  const read = f.store.readJob(job.job_id);
  expect(read.error_class).toBe("dependency_unavailable");
  for (const value of [f.locator, "synthetic-secret", attempt.lease_token, attempt.attempt_id]) {
    expect(JSON.stringify(read)).not.toContain(value);
    expect(JSON.stringify(f.store.listJobs())).not.toContain(value);
  }
});

test("atomic v2-to-v4 migration rolls back DDL and preserves every original table on event failure", async () => {
  const f = await fixture();
  await f.store.ingest(f.input);
  f.store.setPaused(false);
  const original = new Database(f.database, { readonly: true });
  const database = path.join(f.root, "v2.sqlite");
  const v2 = new Database(database);
  const newTables = ["owner_judgments", "wiki_revisions", "processing_inputs", "inbox_entries"];
  const tables = original
    .query<{ name: string; sql: string }, []>(
      "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
    .filter((row) => !newTables.includes(row.name));
  for (const table of tables) v2.run(table.sql);
  for (const table of tables) {
    const rows = original
      .query<Record<string, string | number | null>, []>(`SELECT * FROM ${table.name}`)
      .all();
    for (const row of rows)
      v2.run(
        `INSERT INTO ${table.name} VALUES (${Object.keys(row)
          .map(() => "?")
          .join(",")})`,
        Object.values(row),
      );
  }
  for (const row of original
    .query<{ name: string; tbl_name: string; sql: string | null }, []>(
      "SELECT name, tbl_name, sql FROM sqlite_master WHERE type IN ('trigger','index') AND sql IS NOT NULL",
    )
    .all()) {
    if (!newTables.includes(row.tbl_name)) v2.run(row.sql!);
  }
  original.close();
  v2.run("PRAGMA application_id=1329744972; PRAGMA user_version=2;");
  const before = Object.fromEntries(
    tables.map((table) => [table.name, v2.query(`SELECT * FROM ${table.name}`).all()]),
  );
  v2.run(
    "CREATE TRIGGER fixture_v3_abort BEFORE INSERT ON events WHEN json_extract(NEW.event_json,'$.payload.to_version')=3 BEGIN SELECT RAISE(ABORT,'v3 rollback'); END;",
  );
  expect(() => new LocalConsoleStore({ ...f.options, path: database })).toThrow("v3 rollback");
  expect(v2.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(2);
  for (const table of tables)
    expect(v2.query(`SELECT * FROM ${table.name}`).all()).toEqual(before[table.name]!);
  for (const table of newTables)
    expect(v2.query("SELECT name FROM sqlite_master WHERE name=?").all(table)).toEqual([]);
  v2.run("DROP TRIGGER fixture_v3_abort");
  const migrated = new LocalConsoleStore({ ...f.options, path: database });
  cleanup.push(async () => migrated.close());
  expect(v2.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(4);
  for (const table of tables.filter((table) => table.name !== "events"))
    expect(v2.query(`SELECT * FROM ${table.name}`).all()).toEqual(before[table.name]!);
  expect(migrated.events().slice(0, -2)).toEqual(f.store.events());
  expect(migrated.isPaused()).toBe(false);
  expect(v2.query("PRAGMA foreign_key_check").all()).toEqual([]);
  v2.close();
});
