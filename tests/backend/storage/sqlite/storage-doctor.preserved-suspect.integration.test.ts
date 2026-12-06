import assert from "node:assert/strict";
import childProcesses from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, vi } from "vitest";
import { AuthorityHealthPreflightRunner } from "../../../../src/backend/storage/sqlite/authority-health-runner.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { doctorAuthorityStorage } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { TimelineRecordError } from "../../../../src/backend/storage/sqlite/timeline-repository.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { restoreSchema20CompletionFixture, restoreSchema22WorkerCustodyFixture } from "../../../support/fixtures/storage/historical-run-schema.js";
import { createCredentialDoctorFixtures } from "../../../support/helpers/credential-doctor-fixtures.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); cleanups.length = 0; });
const { fixture } = createCredentialDoctorFixtures(cleanups);
const context = { signal: new AbortController().signal, timeoutMs: 10_000, deadlineMonotonicMs: 10_000, redaction: "presence-only" as const };
const readiness = (f: Awaited<ReturnType<typeof fixture>>) => Promise.all([undefined, f.database.backup].map(owner =>
  new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, owner).run(context)));

function suspectLocation(root: string) {
  const directory = join(root, "backups", "suspects");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const name = `suspect-${"2".repeat(17)}-${randomUUID()}.sqlite`;
  return { directory, name, path: join(directory, name) };
}

function migrateSuspect(f: Awaited<ReturnType<typeof fixture>>, version: number) {
  const suspect = suspectLocation(f.root);
  const database = new DatabaseSync(suspect.path);
  try {
    database.exec("PRAGMA journal_mode=WAL");
    for (const migration of SQLITE_MIGRATIONS.filter(migration => migration.version <= version)) {
      for (const statement of migration.statements) database.exec(statement);
    }
    database.exec(`PRAGMA application_id=${AUTHORITY_APPLICATION_ID}; PRAGMA user_version=${version}`);
    const { installationId, profileId } = f.admission.profileBinding;
    database.prepare(`INSERT INTO database_states (id, schema_version, authority_generation, updated_at,
      search_generation, search_state, installation_id, profile_id) VALUES (1, ?, 0, ?, 0, 'ready', ?, ?)`)
      .run(version, CONFIG_SNAPSHOT.capturedAt, installationId, profileId);
  } finally { database.close(); }
  chmodSync(suspect.path, 0o600);
  return suspect;
}

function preserveSuspect(f: Awaited<ReturnType<typeof fixture>>, schema: 20 | 21, untombstonedRunId?: string, newerWriteRunId?: string): void {
  const { path } = suspectLocation(f.root);
  const live = new DatabaseSync(f.options.authorityPath, { readOnly: true });
  try { live.exec(`VACUUM INTO '${path}'`); } finally { live.close(); }
  chmodSync(path, 0o600);
  const raw = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  try {
    raw.exec("BEGIN EXCLUSIVE");
    if (schema === 20) restoreSchema20CompletionFixture(raw);
    else { restoreSchema22WorkerCustodyFixture(raw); raw.exec("UPDATE database_states SET schema_version=21; PRAGMA user_version=21"); }
    if (untombstonedRunId !== undefined) raw.prepare(`INSERT INTO runs(id,workflow,item_id,attempt,state,priority,claim_generation,version,settings_snapshot_id,
      descriptor_version,contract_fingerprint,trace_id,dry_run,local_day,enqueued_at,envelope_json,lifecycle_json,created_at,updated_at)
      VALUES(?,'person-lookup','item-1',1,'queued','interactive',0,1,?,1,?,?,1,'2026-11-07','2026-11-07T00:00:00.000Z','{}','{}','2026-11-07T00:00:00.000Z','2026-11-07T00:00:00.000Z')`)
      .run(untombstonedRunId, randomUUID(), "f".repeat(64), "a".repeat(32));
    if (newerWriteRunId !== undefined) {
      raw.prepare("UPDATE runs SET version=version+1 WHERE id=?").run(newerWriteRunId);
      raw.prepare("INSERT INTO write_attempts(id,intent_id,generation,run_id,payload_json,created_at) VALUES(?,?,1,?,'{}','2026-11-07T00:00:00.000Z')")
        .run(randomUUID(), randomUUID(), newerWriteRunId);
    }
    raw.exec("COMMIT");
  } finally { raw.close(); }
}

describe("storage doctor over a preserved suspect at a historical schema", () => {
  it.each([8, 23, CURRENT_AUTHORITY_SCHEMA_VERSION - 1])("reads a migration-built schema-%i suspect without changing the image", async (version) => {
    const f = await fixture();
    const { directory, name, path } = migrateSuspect(f, version);
    const bytes = readFileSync(path);
    const { mtimeNs } = statSync(path, { bigint: true });
    assert.deepEqual(readdirSync(directory), [name]);

    const report = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);

    assert.equal(report.spanAuthority.state, "reconciled", JSON.stringify(report.spanAuthority));
    assert.deepEqual(readFileSync(path), bytes);
    assert.equal(statSync(path, { bigint: true }).mtimeNs, mtimeNs);
    assert.deepEqual(readdirSync(directory), [name]);
  });

  it.each([
    { suffix: "", change: "timestamp", accepted: false },
    { suffix: "-wal", change: "timestamp", accepted: false },
    { suffix: "-shm", change: "timestamp", accepted: true },
    { suffix: "", change: "identity", accepted: false },
    { suffix: "-wal", change: "identity", accepted: false },
    { suffix: "-shm", change: "identity", accepted: false },
  ])("judges a $change change to the preserved '$suffix' file during inspection", async ({ suffix, change, accepted }) => {
    const f = await fixture();
    const { path } = migrateSuspect(f, CURRENT_AUTHORITY_SCHEMA_VERSION - 1);
    writeFileSync(`${path}-wal`, "", { mode: 0o600 });
    writeFileSync(`${path}-shm`, Buffer.alloc(32 * 1024), { mode: 0o600 });
    const target = `${path}${suffix}`;
    const inspect = AuthorityDatabase.stopped.inspectPreservedRecoveryEvidenceReadOnly;
    const read = vi.spyOn(AuthorityDatabase.stopped, "inspectPreservedRecoveryEvidenceReadOnly").mockImplementation((...args) => {
      const evidence = inspect(...args);
      if (change === "timestamp") utimesSync(target, new Date("2001-01-01"), new Date("2001-01-01"));
      else {
        const replacement = join(f.root, "replacement");
        copyFileSync(target, replacement);
        renameSync(replacement, target);
      }
      return evidence;
    });
    try {
      const report = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);
      assert.equal(read.mock.calls.length, 1);
      if (accepted) assert.equal(report.spanAuthority.state, "reconciled", JSON.stringify(report.spanAuthority));
      else assert.deepEqual(report.spanAuthority, { state: "unavailable", cause: {
        code: "span-stream-invalid", summary: "preserved authority file changed during inspection",
      } });
    } finally { read.mockRestore(); }
  });

  it("refuses an unsupported schema and a damaged suspect with the existing reader errors", async () => {
    const f = await fixture();
    const version = CURRENT_AUTHORITY_SCHEMA_VERSION - 1;
    const { path } = migrateSuspect(f, version);
    const futureVersion = CURRENT_AUTHORITY_SCHEMA_VERSION + 1;
    const changeSuspect = (statement: string) => {
      const database = new DatabaseSync(path);
      try { database.exec(statement); } finally { database.close(); }
    };
    const inspect = () => AuthorityDatabase.stopped.inspectPreservedRecoveryEvidenceReadOnly(f.admission, path);

    changeSuspect(`PRAGMA user_version=${futureVersion}`);
    assert.throws(inspect, new TimelineRecordError(`preserved authority schema ${futureVersion} is not openable`));

    changeSuspect(`PRAGMA user_version=${version}; DROP TABLE run_search`);
    assert.throws(inspect, new TimelineRecordError(`preserved authority tables do not match schema ${version}`));
  });

  it("reports authored corpus diagnostics and withholds path-bearing error messages", async () => {
    const f = await fixture();
    const { directory, path } = migrateSuspect(f, CURRENT_AUTHORITY_SCHEMA_VERSION - 1);
    const read = vi.spyOn(AuthorityDatabase.stopped, "inspectPreservedRecoveryEvidenceReadOnly");
    try {
      read.mockImplementationOnce(() => { throw new TimelineRecordError("preserved authority is not the HR authority store"); });
      read.mockImplementationOnce(() => { throw Object.assign(new Error(`read failed for ${path}`), { code: "EACCES" }); });
      for (const summary of ["preserved authority is not the HR authority store", "span corpus spans could not be safely inspected (EACCES)"]) {
        const report = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);
        assert.deepEqual(report.spanAuthority, { state: "unavailable", cause: { code: "span-stream-invalid", summary } });
      }
    } finally { read.mockRestore(); }
    writeFileSync(join(directory, "synthetic-private-filename"), "");
    const report = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);
    assert.deepEqual(report.spanAuthority, { state: "unavailable", cause: {
      code: "span-stream-invalid", summary: "preserved authority directory contains an unexpected entry",
    } });
  });

  it.each([20, 21] as const)("reconciles span authority and keeps authority.health healthy for a schema-%i suspect", async (schema) => {
    const f = await fixture();
    preserveSuspect(f, schema);
    const report = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);
    assert.equal(report.spanAuthority.state, "reconciled", JSON.stringify(report.spanAuthority));
    for (const observation of await readiness(f)) assert.equal(observation.state, "healthy", observation.summary);
  });

  it("captures a preserved suspect for live readiness without waiting synchronously for its copy process", async () => {
    const f = await fixture();
    const { path } = migrateSuspect(f, CURRENT_AUTHORITY_SCHEMA_VERSION - 1);
    const copying = vi.spyOn(childProcesses, "spawnSync");
    syncBuiltinESMExports();
    try {
      const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
      const observation = await runner.run(context);
      assert.equal(observation.state, "healthy", observation.summary);
      const waitedForCopy = copying.mock.calls.some(([, args]) =>
        Array.isArray(args) && args.some(arg => typeof arg === "string" && arg.includes(JSON.stringify(path))));
      assert.equal(waitedForCopy, false, "live readiness synchronously waited for the preserved snapshot copy");
    } finally {
      copying.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("still reports a schema-21 suspect run the current store neither retains nor tombstones", async () => {
    const f = await fixture();
    const runId = randomUUID();
    const before = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);
    preserveSuspect(f, 21, runId);
    const report = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);
    assert.equal(report.spanAuthority.state, "degraded", JSON.stringify(report.spanAuthority));
    if (report.spanAuthority.state !== "degraded") return;
    assert.ok(report.spanAuthority.problems.some(problem => problem.state === "missing" && problem.runId === runId), JSON.stringify(report.spanAuthority.problems));
    assert.equal(f.database.authority.runs.get(runId), undefined);
    assert.equal(report.authority.state, "healthy");
    assert.deepEqual({ authority: report.authority, counts: report.counts }, { authority: before.authority, counts: before.counts });
    for (const observation of await readiness(f)) assert.equal(observation.state, "unhealthy", observation.summary);
  });

  it("reports restore-loss when a schema-21 suspect holds newer write evidence for a run the current store still has", async () => {
    const f = await fixture();
    f.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    f.database.authority.runs.enqueue(QUEUED_RUN);
    const e = QUEUED_RUN.envelope;
    createTimelineEmitter({ repository: f.database.authority.timelineEvents, clock: systemClock, pid: 4242 }).emit({
      ts: e.enqueuedAt, workflow: e.workflow, runId: e.runId, attempt: e.attempt, traceId: e.traceId, t: "run.queued", kind: "run",
      spanPath: e.traceId, itemId: e.itemId, shape: e.shape, priority: e.priority, dryRun: e.dryRun, actorId: "local-operator",
      title: "Restore-loss run", descriptorVersion: e.descriptorVersion, contractFingerprint: e.contractFingerprint,
      resolvedInstance: e.resolvedInstance, configFingerprint: e.configFingerprint, configSnapshotId: e.configSnapshotId });
    preserveSuspect(f, 21, undefined, e.runId);
    assert.ok(f.database.authority.runs.get(e.runId));
    const report = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);
    assert.equal(report.spanAuthority.state, "degraded", JSON.stringify(report.spanAuthority));
    if (report.spanAuthority.state !== "degraded") return;
    assert.ok(report.spanAuthority.problems.some(problem => problem.state === "restore-loss" && problem.runId === e.runId
      && problem.possibleExternalWrite === true), JSON.stringify(report.spanAuthority.problems));
    for (const observation of await readiness(f)) assert.equal(observation.state, "unhealthy", observation.summary);
  });
});
