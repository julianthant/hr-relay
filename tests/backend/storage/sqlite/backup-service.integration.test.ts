import { createBackupFixtures, takeStoppedProfileBackupFixture } from "../../../support/helpers/storage/backup-fixtures.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { afterEach,describe,it,vi } from "vitest";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { inspectAuthorityBackupReadOnly } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import * as backupInspectionWorker from "../../../../src/backend/storage/sqlite/backup-inspection-worker.js";
import { authoritySourceDatabaseIdentity } from "../../../../src/backend/storage/sqlite/database-identity.js";
import { backupLogPaths, verifyBackupManifestAtPath, verifyBackupManifestOffThread } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { copyLiveLogDatabases, sealBackupLogDatabases } from "../../../../src/backend/storage/sqlite/log-database-maintenance.js";
import { openLogDatabases } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { startLogWriter } from "../../../../src/backend/storage/events/log-writer.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { requireLifecycleApplied, resumeSystemPausedRuns, RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";
import { doctorAuthorityStorage } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { upgradeProfileAtStartup, upgradeReadyProfileStorage } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { hostFacts, readyBoundEight } from "../../../support/helpers/storage/ready-bound-upgrade.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { runRecordFromRow } from "../../../../src/backend/storage/sqlite/run-record-row.js";

const NOW = "2026-09-06T20:00:00.000Z";
const CLOCK = manualClock(new Date(NOW));
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of [...cleanups]) { cleanup(); cleanups.splice(cleanups.indexOf(cleanup), 1); } });
const { openCurrentWorld, takeBackup } = createBackupFixtures(cleanups, CLOCK);


describe("DB-only authority backups", () => {

  it.skipIf(process.platform === "win32")("upgrades after interrupted backup publication and retains only a verified backup for recovery", async () => {
    const f = await readyBoundEight();
    try {
      const directory = join(f.stateRoot, "backups", "authority");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const stage = join(directory, `.authority-${randomUUID()}.sqlite.tmp`);
      const token = randomUUID();
      const unpublishedStage = join(directory, `.authority-${token}.sqlite.tmp`);
      const unpublished = join(directory, `authority-g0-20260906200000000-${token}.sqlite`);
      const interruption = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { readFileSync, writeFileSync, renameSync } from "node:fs";
        import { DatabaseSync } from "node:sqlite";
        const [source, stage, unpublishedStage, unpublished] = process.argv.slice(1);
        const bytes = readFileSync(source);
        writeFileSync(stage, bytes.subarray(0, 128), { mode: 0o600 });
        writeFileSync(unpublishedStage, bytes, { mode: 0o600 });
        const untrusted = new DatabaseSync(unpublishedStage);
        untrusted.exec("PRAGMA application_id=0");
        untrusted.close();
        renameSync(unpublishedStage, unpublished);
        process.kill(process.pid, "SIGKILL");
      `, f.path, stage, unpublishedStage, unpublished], { encoding: "utf8" });
      assert.equal(interruption.signal, "SIGKILL", interruption.stderr);
      const partialBytes = readFileSync(stage), unpublishedBytes = readFileSync(unpublished);

      await assert.rejects(
        upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.claim, { plan: true, hostFacts }, CLOCK),
        /profile-stopped-upgrade-backup-membership-unproved/u,
      );
      assert.deepEqual(readFileSync(stage), partialBytes);
      assert.deepEqual(readFileSync(unpublished), unpublishedBytes);

      const retry = await upgradeProfileAtStartup(profileBrowserClosure, f.machine, f.claim, hostFacts, CLOCK);
      assert.equal(retry.state, "upgraded");
      assert.equal(existsSync(stage), false);
      assert.equal(existsSync(unpublished), false);
      const manifests = readdirSync(directory).filter(name => name.endsWith(".manifest.json"));
      assert.equal(manifests.length, 1);
      const manifestPath = join(directory, manifests[0]);
      const admission = f.machine.profiles.admitProfile(f.claim);
      let verified: Awaited<ReturnType<typeof verifyBackupManifestAtPath>>;
      try {
        verified = await verifyBackupManifestAtPath(admission, manifestPath);
        assert.equal(verified.manifest.schemaVersion, 8);
        assert.deepEqual(readdirSync(directory).sort(), [verified.manifest.backupFileName, manifests[0]].sort());
        const report = await doctorAuthorityStorage(admission, {
          authorityPath: f.path, stateRoot: f.stateRoot, stateRootTrustAnchor: f.workspace,
          backupDirectory: directory, busyTimeoutMs: 250,
        }, CLOCK);
        assert.equal(report.spanAuthority.state, "reconciled", JSON.stringify(report.spanAuthority));
      } finally { admission.release(); }

      const recordedBytes = readFileSync(verified.backupPath);
      rmSync(manifestPath);
      await assert.rejects(upgradeProfileAtStartup(profileBrowserClosure, f.machine, f.claim, hostFacts, CLOCK),
        /profile-stopped-upgrade-backup-membership-unproved/u);
      assert.deepEqual(readFileSync(verified.backupPath), recordedBytes);
    } finally { await f.close(); }
  });

  it("preserves checksum and source-identity refusals", async () => {
    const world = await openCurrentWorld();
    const { manifest, manifestPath } = await takeBackup(world);
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, sourceDatabaseIdentity: "f".repeat(64) }));
    await assert.rejects(
      verifyBackupManifestAtPath(world.admission, manifestPath),
      /belongs to a different authority database/u,
    );
    writeFileSync(manifestPath, JSON.stringify(manifest));
    writeFileSync(join(world.backupDirectory, manifest.backupFileName), "tampered");
    await assert.rejects(
      verifyBackupManifestAtPath(world.admission, manifestPath),
      /byte size does not match verified manifest/u,
    );
  });

  it("uses the asynchronous registry proof when admitting a backup to the inspection thread", async () => {
    const world = await openCurrentWorld();
    const { manifest, manifestPath } = await takeBackup(world);
    const backupPath = join(world.backupDirectory, manifest.backupFileName);
    const registry = join(world.machine.stateRoot, "machine", "profiles.json"), lstat = fs.lstatSync;
    const inspect = backupInspectionWorker.inspectAuthorityBackupOffThread;
    let checkingBackup = false, checked = false;
    const custody = vi.spyOn(backupInspectionWorker, "inspectAuthorityBackupOffThread").mockImplementation((...args) => {
      checkingBackup = args[1] === backupPath;
      checked ||= checkingBackup;
      try { return inspect(...args); } finally { checkingBackup = false; }
    });
    const witness = vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
      if (checkingBackup) assert.notEqual(args[0], registry, "backup inspection admission must use the asynchronous registry proof");
      return Reflect.apply(lstat, fs, args);
    });
    syncBuiltinESMExports();
    try {
      const verified = await verifyBackupManifestOffThread(world.admission, manifestPath, {});
      assert.equal(verified.manifest.sha256, manifest.sha256);
      assert.ok(checked);
    } finally { witness.mockRestore(); syncBuiltinESMExports(); custody.mockRestore(); }
  });

  it("checks the issued profile against both manifest and inspected copy", async () => {
    const world = await openCurrentWorld(), other = await openCurrentWorld();
    const own = await takeBackup(world), foreign = await takeBackup(other);
    const binding = world.admission.profileBinding;
    const otherBinding = other.admission.profileBinding;
    writeFileSync(own.manifestPath, JSON.stringify({ ...own.manifest, ...otherBinding,
      sourceDatabaseIdentity: authoritySourceDatabaseIdentity({ kind: "profile", binding }),
      verification: { ...own.manifest.verification, ...otherBinding } }));
    await assert.rejects(verifyBackupManifestAtPath(world.admission, own.manifestPath), /backup-profile-binding-mismatch/u);

    const foreignPath = join(other.backupDirectory, foreign.manifest.backupFileName);
    const ownPath = join(world.backupDirectory, own.manifest.backupFileName);
    const ownFiles = [ownPath, ...backupLogPaths(ownPath)];
    [foreignPath, ...backupLogPaths(foreignPath)].forEach((path, index) => copyFileSync(path, ownFiles[index]));
    writeFileSync(own.manifestPath, JSON.stringify({ ...foreign.manifest, ...binding,
      backupFileName: own.manifest.backupFileName,
      sourceDatabaseIdentity: authoritySourceDatabaseIdentity({ kind: "profile", binding }),
      verification: { ...foreign.manifest.verification, ...binding } }));
    await assert.rejects(verifyBackupManifestAtPath(world.admission, own.manifestPath), /backup-profile-binding-mismatch/u);
  });

  it.each([0, 1])("refuses noncurrent schema %s without changing source bytes", async version => {
    const world = await openCurrentWorld();
    world.closeDatabase();
    const raw = new DatabaseSync(world.authorityPath);
    try { raw.exec(`PRAGMA user_version=${String(version)}`); } finally { raw.close(); }
    const bytes = readFileSync(world.authorityPath);
    const inspection = world.machine.copies.verifiedReadOnlyCopy(world.authorityPath, createHash("sha256").update(bytes).digest("hex"));
    assert.throws(() => inspection.assertProfileRuntime(), /profile-bound-authority-required/);
    try { assert.throws(()=>inspectAuthorityBackupReadOnly(inspection, world.authorityPath),/normal-authority-schema-mismatch/u); } finally { inspection.release(); }
    assert.deepEqual(readFileSync(world.authorityPath),bytes);
    assert.equal(existsSync(`${world.authorityPath}-wal`),false);
    assert.equal(existsSync(`${world.authorityPath}-shm`),false);
  });

  it.each([
    ["table", "CREATE TABLE unauthorized_table (id INTEGER) STRICT"],
    ["column", "ALTER TABLE runs ADD COLUMN unauthorized_column TEXT"],
    ["index", "CREATE INDEX unauthorized_index ON runs(id)"],
    ["trigger", "CREATE TRIGGER unauthorized_trigger BEFORE DELETE ON runs BEGIN SELECT RAISE(ABORT,'unauthorized'); END"],
  ])("refuses a current schema with an extra %s", async (_kind, statement) => {
    const world = await openCurrentWorld();
    world.closeDatabase();
    const raw = new DatabaseSync(world.authorityPath);
    try { raw.exec(statement); } finally { raw.close(); }
    const bytes = readFileSync(world.authorityPath);
    const inspection = world.machine.copies.verifiedReadOnlyCopy(world.authorityPath, createHash("sha256").update(bytes).digest("hex"));
    assert.throws(() => inspection.assertProfileRuntime(), /profile-bound-authority-required/);
    try { assert.throws(()=>inspectAuthorityBackupReadOnly(inspection, world.authorityPath,CURRENT_AUTHORITY_SCHEMA_VERSION),/authority-native-schema-shape-mismatch/u); } finally { inspection.release(); }
    assert.deepEqual(readFileSync(world.authorityPath),bytes);
    assert.equal(existsSync(`${world.authorityPath}-wal`),false);
    assert.equal(existsSync(`${world.authorityPath}-shm`),false);
  });
});

function runWithLogRows(world: Awaited<ReturnType<typeof openCurrentWorld>>, seed: number) {
  const run = runRecordOf({ seed, enqueuedAt: NOW });
  world.database.authority.runs.enqueue(run);
  const timeline = world.database.authority.timelineEvents;
  const captured = captureLogs(world.database);
  createTimelineEmitter({ repository: timeline, clock: CLOCK }).emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Backup order" }));
  const { runId, attempt, traceId } = run.envelope;
  createNoteTimelineWriter({ repository: timeline, clock: CLOCK }).emitNote({ workflow: "person-lookup",
    address: { runId, attempt, traceId, spanPath: traceId }, level: "step", message: `Step of run ${String(seed)}` });
  captured.unbind();
  const logs = openLogDatabases(world.authorityPath, world.stateRoot);
  try { logs.reconcile(); logs.apply(captured.mutations); } finally { logs.close(); }
  const cancelled = runService(world).transition({ commandId: randomUUID(), runId, expectedVersion: run.version,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } });
  assert.equal(cancelled.state, "applied", JSON.stringify(cancelled));
  if (cancelled.state !== "applied") throw new Error("cancel refused");
  return cancelled.run;
}
const runService = (world: Awaited<ReturnType<typeof openCurrentWorld>>) => new RunRecordService({ database: world.database, clock: CLOCK,
  ids: { uuid: randomUUID }, publishQueued: () => { throw new Error("unexpected queue publication"); } });
const countRows = (path: string, sql: string, ...params: string[]) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return Number(db.prepare(sql).get(...params)?.count); } finally { db.close(); }
};

describe("backup log copy and state snapshot order", () => {
  it.each(["missing", "truncated"] as const)("refuses a stopped backup with a %s dashboard database before publishing a manifest", async damage => {
    const world = await openCurrentWorld();
    world.closeDatabase();
    assert.ok(existsSync(join(world.stateRoot, "timeline.db")));
    const dashboard = join(world.stateRoot, "dashboard.db");
    assert.ok(existsSync(dashboard));
    if (damage === "missing") rmSync(dashboard);
    else writeFileSync(dashboard, "");
    await assert.rejects(takeStoppedProfileBackupFixture(world.admission, CLOCK),
      damage === "missing" ? /log-database-file-unsafe/u : /log-database-version-mismatch/u);
    if (damage === "missing") assert.equal(existsSync(dashboard), false);
    else assert.equal(readFileSync(dashboard).length, 0);
    assert.deepEqual(existsSync(world.backupDirectory)
      ? readdirSync(world.backupDirectory).filter(name => name.endsWith(".manifest.json")) : [], []);
  });

  it("refuses to read a post-cutover backup whose manifest omits the log pair", async () => {
    const world = await openCurrentWorld();
    const { manifest, manifestPath } = await takeBackup(world);
    assert.equal(manifest.manifestVersion, 4);
    const { logFiles, ...withoutLogs } = manifest;
    assert.ok(logFiles);
    writeFileSync(manifestPath, JSON.stringify(withoutLogs));
    await assert.rejects(verifyBackupManifestAtPath(world.admission, manifestPath), /backup-log-files-required/u);
  });

  it("refuses to seal an incomplete staged log pair", async () => {
    const world = await openCurrentWorld();
    const logDir = join(world.stateRoot, "unproved-logs");
    mkdirSync(logDir, { mode: 0o700 });
    await copyLiveLogDatabases(world.stateRoot, logDir);
    rmSync(join(logDir, "dashboard.db"));
    assert.throws(() => sealBackupLogDatabases(world.authorityPath, logDir, false), /log-database-file-unsafe/u);
    assert.equal(existsSync(join(logDir, "dashboard.db")), false);
  });

  it("refuses a log file carrying an unexpected trigger before the writer or seal acknowledges anything", async () => {
    const world = await openCurrentWorld();
    const suppress = "CREATE TRIGGER suppress_insert BEFORE INSERT ON timeline_events BEGIN SELECT RAISE(IGNORE); END";
    const logDir = join(world.stateRoot, "tampered-logs");
    mkdirSync(logDir, { mode: 0o700 });
    await copyLiveLogDatabases(world.stateRoot, logDir);
    for (const root of [logDir, world.stateRoot]) {
      using raw = new DatabaseSync(join(root, "timeline.db"));
      raw.exec(suppress);
    }
    assert.throws(() => sealBackupLogDatabases(world.authorityPath, logDir, false), /log-database-schema-mismatch/u);
    assert.throws(() => openLogDatabases(world.authorityPath, world.stateRoot).close(), /log-database-schema-mismatch/u);
    const writer = startLogWriter({ statePath: world.authorityPath, root: world.stateRoot, onFault: () => {} });
    try { await assert.rejects(writer.ready, /log-writer-failed/u); }
    finally { await writer.close().catch(() => {}); }
  });

  it("retries an interleaved deletion and admission before publishing a backup with the queued log row", async () => {
    const world = await openCurrentWorld();
    world.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const doomed = runWithLogRows(world, 701), doomedId = doomed.envelope.runId;
    const admitted = runRecordOf({ seed: 702, enqueuedAt: NOW });
    const liveTimeline = join(world.stateRoot, "timeline.db");
    assert.ok(countRows(liveTimeline, "SELECT count(*) AS count FROM timeline_events WHERE run_id=?", doomedId) > 0);
    const writer = startLogWriter({ statePath: world.authorityPath, root: world.stateRoot, onFault: () => {} });
    const unbind = world.database.bindLogPublisher(writer.publish);
    const original = world.database.backup.onlineBackupTo.bind(world.database);
    let attempts = 0;
    vi.spyOn(world.database.backup, "onlineBackupTo").mockImplementation(async destination => {
      if (++attempts === 1) {
        const outcome = runService(world).delete({ runId: doomedId, commandId: randomUUID(), expectedVersion: doomed.version });
        assert.equal(outcome.state, "deleted", JSON.stringify(outcome));
        world.database.withAuthorityTransaction(repositories => {
          assert.equal(repositories.runs.enqueue(admitted).state, "inserted");
          createTimelineEmitter({ repository: repositories.timelineEvents, clock: CLOCK })
            .emit(runQueuedSpanEvent({ run: admitted, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Backup admission" }));
        });
      }
      return original(destination);
    });
    try {
      await writer.ready;
      const { manifest, manifestPath } = await takeBackup(world);
      assert.equal(attempts, 2);
      assert.deepEqual(readdirSync(world.backupDirectory).filter(name => name.endsWith(".manifest.json")), [basename(manifestPath)]);
      const { backupPath } = await verifyBackupManifestAtPath(world.admission, manifestPath);
      assert.equal(countRows(backupPath, "SELECT count(*) AS count FROM runs WHERE id=?", doomedId), 0);
      assert.equal(countRows(backupPath, "SELECT count(*) AS count FROM deleted_runs WHERE run_id=?", doomedId), 1);
      assert.equal(countRows(backupPath, "SELECT count(*) AS count FROM runs WHERE id=?", admitted.envelope.runId), 1);
      const [timelineCopy] = backupLogPaths(backupPath);
      assert.equal(manifest.manifestVersion, 4);
      assert.equal(countRows(timelineCopy, "SELECT count(*) AS count FROM timeline_events WHERE run_id=?", doomedId), 0);
      assert.equal(countRows(timelineCopy, "SELECT count(*) AS count FROM timeline_events WHERE run_id=? AND kind='run.queued'", admitted.envelope.runId), 1);
    } finally { unbind(); await writer.close(); }
  });

  it("refuses a log copy holding a run the state snapshot neither holds nor tombstones", async () => {
    const world = await openCurrentWorld();
    world.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const run = runWithLogRows(world, 703);
    const logDir = join(world.stateRoot, "unproved-logs");
    mkdirSync(logDir, { mode: 0o700 });
    await copyLiveLogDatabases(world.stateRoot, logDir);
    const statePath = join(world.stateRoot, "unproved-state.sqlite");
    await world.database.backup.onlineBackupTo(statePath);
    const state = new DatabaseSync(statePath, { enableForeignKeyConstraints: false });
    try {
      for (const { name } of state.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='runs'").all()) state.exec(`DROP TRIGGER "${String(name)}"`);
      state.prepare("DELETE FROM runs WHERE id=?").run(run.envelope.runId);
    } finally { state.close(); }
    assert.throws(() => sealBackupLogDatabases(statePath, logDir, false), /backup-log-boundary-unproved/u);
  });

  it("waits for an admission whose committed log row is still in transit", async () => {
    const world = await openCurrentWorld();
    world.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const run = runRecordOf({ seed: 704, enqueuedAt: NOW });
    const writer = startLogWriter({ statePath: world.authorityPath, root: world.stateRoot, onFault: () => {} });
    try {
      await writer.ready;
      const captured = captureLogs(world.database);
      world.database.withAuthorityTransaction(repositories => {
        assert.equal(repositories.runs.enqueue(run).state, "inserted");
        createTimelineEmitter({ repository: repositories.timelineEvents, clock: CLOCK })
          .emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Admission in transit" }));
      });
      captured.unbind();
      await assert.rejects(takeBackup(world), /backup-log-boundary-unproved/u);
      assert.deepEqual(readdirSync(world.backupDirectory), []);
      for (const mutation of captured.mutations) writer.publish(mutation);
      const { manifestPath } = await takeBackup(world);
      const { backupPath } = await verifyBackupManifestAtPath(world.admission, manifestPath);
      assert.equal(countRows(backupLogPaths(backupPath)[0],
        "SELECT count(*) AS count FROM timeline_events WHERE run_id=? AND kind='run.queued'", run.envelope.runId), 1);
    } finally { await writer.close(); }
  });

  it("refuses a backup while a committed gate resolution is still in transit and publishes it once delivered", async () => {
    const world = await openCurrentWorld();
    world.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const run = runRecordOf({ seed: 706, enqueuedAt: NOW });
    const writer = startLogWriter({ statePath: world.authorityPath, root: world.stateRoot, onFault: () => {} });
    try {
      await writer.ready;
      const captured = captureLogs(world.database);
      world.database.withAuthorityTransaction(repositories => {
        assert.equal(repositories.runs.enqueue(run).state, "inserted");
        const emitter = createTimelineEmitter({ repository: repositories.timelineEvents, clock: CLOCK });
        emitter.emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Gate in transit" }));
        const { workflow, runId, attempt, traceId } = run.envelope;
        emitter.emit({ t: "gate.resolved", ts: NOW, workflow, runId, attempt, traceId, spanPath: traceId,
          gate: "approval", resolutionKey: "approved", resultHash: "a".repeat(64) });
      });
      captured.unbind();
      const isGate = (mutation: (typeof captured.mutations)[number]) => mutation.kind === "append"
        && mutation.record.payload.kind === "span" && mutation.record.payload.event.t === "gate.resolved";
      const gate = captured.mutations.find(isGate);
      assert.ok(gate?.kind === "append");
      for (const mutation of captured.mutations.filter(mutation => !isGate(mutation))) writer.publish(mutation);
      await assert.rejects(takeBackup(world), /backup-log-boundary-unproved/u);
      assert.deepEqual(readdirSync(world.backupDirectory), []);
      writer.publish(gate);
      const { manifestPath } = await takeBackup(world);
      const { backupPath } = await verifyBackupManifestAtPath(world.admission, manifestPath);
      assert.equal(countRows(backupLogPaths(backupPath)[0], "SELECT count(*) AS count FROM timeline_events WHERE id=?", gate.record.eventId), 1);
    } finally { await writer.close(); }
  });

  it("seals a split-log predecessor only for a stopped schema upgrade backup", async () => {
    const world = await openCurrentWorld();
    const predecessor = CURRENT_AUTHORITY_SCHEMA_VERSION - 1;
    const { installationId, profileId } = world.admission.profileBinding;
    world.closeDatabase();
    for (const suffix of ["", "-shm", "-wal", "-journal"]) rmSync(world.authorityPath + suffix, { force: true });
    {
      using database = new DatabaseSync(world.authorityPath);
      for (const migration of SQLITE_MIGRATIONS.filter(({ version }) => version <= predecessor)) {
        for (const statement of migration.statements) database.exec(statement);
      }
      database.exec(`PRAGMA application_id=${AUTHORITY_APPLICATION_ID}; PRAGMA user_version=${predecessor}`);
      database.prepare(`INSERT INTO database_states (id, schema_version, authority_generation, updated_at,
        search_generation, search_state, installation_id, profile_id) VALUES (1, ?, 0, ?, 0, 'ready', ?, ?)`)
        .run(predecessor, NOW, installationId, profileId);
    }
    chmodSync(world.authorityPath, 0o600);
    const ordinaryLogs = join(world.workspace, "ordinary-stopped-logs");
    mkdirSync(ordinaryLogs, { mode: 0o700 });
    await copyLiveLogDatabases(world.stateRoot, ordinaryLogs, true);
    assert.throws(() => sealBackupLogDatabases(world.authorityPath, ordinaryLogs, true), /log-database-state-schema-mismatch/u);

    const report = await upgradeProfileAtStartup(profileBrowserClosure, world.machine, profileId, hostFacts, CLOCK);
    assert.equal(report.state, "upgraded");
    assert.equal(report.fromSchemaVersion, predecessor);
    assert.equal(report.toSchemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
    const manifests = readdirSync(world.backupDirectory).filter(name => name.endsWith(".manifest.json"));
    assert.equal(manifests.length, 1);
    const { manifest } = await verifyBackupManifestAtPath(world.admission, join(world.backupDirectory, manifests[0]));
    assert.ok("logFiles" in manifest && manifest.logFiles);
    assert.equal(manifest.schemaVersion, predecessor);
  });

  it("upgrades a stopped schema-59 copy and keeps its legacy pause held after startup Resume", async () => {
    const world = await openCurrentWorld();
    world.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const run = runRecordOf({ seed: 708, enqueuedAt: NOW });
    assert.equal(world.database.authority.runs.enqueue(run).state, "inserted");
    const { runId } = run.envelope;
    const commandId = randomUUID();
    const paused = requireLifecycleApplied(runService(world).pause({ commandId, runId, expectedVersion: run.version }));
    const originalAudit = world.database.authority.lifecycleJournal.findAuditByCommand(commandId);
    assert.ok(originalAudit);
    world.closeDatabase();

    {
      using predecessor = new DatabaseSync(world.authorityPath);
      predecessor.exec(`BEGIN EXCLUSIVE;
        UPDATE runs SET lifecycle_json=json_remove(lifecycle_json,'$.pause.origin') WHERE pause_state IS NOT NULL;
        UPDATE database_states SET schema_version=59;
        PRAGMA user_version=59;
        COMMIT`);
      assert.throws(() => runRecordFromRow(predecessor.prepare("SELECT * FROM runs").get()));
    }

    const report = await upgradeProfileAtStartup(profileBrowserClosure, world.machine, world.admission.profileBinding.profileId, hostFacts, CLOCK);
    assert.equal(report.state, "upgraded");
    assert.equal(report.fromSchemaVersion, 59);
    assert.equal(report.toSchemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
    const manifests = readdirSync(world.backupDirectory).filter(name => name.endsWith(".manifest.json"));
    assert.equal(manifests.length, 1);
    const { backupPath, manifest } = await verifyBackupManifestAtPath(world.admission, join(world.backupDirectory, manifests[0]));
    assert.equal(manifest.schemaVersion, 59);
    using backup = new DatabaseSync(backupPath, { readOnly: true });
    const legacy = backup.prepare("SELECT pause_state AS state, json_extract(lifecycle_json,'$.pause.origin') AS origin FROM runs").get();
    assert.equal(legacy?.state, "paused");
    assert.equal(legacy?.origin, null);

    const upgraded = AuthorityDatabase.open(world.admission, { path: world.authorityPath, busyTimeoutMs: 250,
      migrationOwner: "backup-test" }, CLOCK, undefined, undefined, undefined, world.credentials);
    try {
      resumeSystemPausedRuns(upgraded, runService({ ...world, database: upgraded }));
      assert.deepEqual(upgraded.authority.runs.get(runId), paused);
      assert.equal(upgraded.authority.lifecycleJournal.findRunResume(runId), undefined);
      assert.deepEqual(upgraded.authority.lifecycleJournal.findAuditByCommand(commandId), originalAudit);
    } finally { upgraded.close(); }
  });

  it("replays undelivered evidence into a stopped backup's copy without touching the live log", async () => {
    const world = await openCurrentWorld();
    world.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const run = runRecordOf({ seed: 707, enqueuedAt: NOW });
    const captured = captureLogs(world.database);
    world.database.withAuthorityTransaction(repositories => {
      assert.equal(repositories.runs.enqueue(run).state, "inserted");
      createTimelineEmitter({ repository: repositories.timelineEvents, clock: CLOCK })
        .emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Stopped before delivery" }));
    });
    captured.unbind();
    const [publication] = captured.mutations;
    assert.ok(publication?.kind === "append");
    const query = "SELECT count(*) AS count FROM timeline_events WHERE id=?";
    world.closeDatabase();
    const { manifests: [manifest] } = await takeStoppedProfileBackupFixture(world.admission, CLOCK);
    assert.ok(manifest);
    const { backupPath } = await verifyBackupManifestAtPath(world.admission, join(world.backupDirectory, `${manifest.backupFileName}.manifest.json`));
    assert.equal(countRows(backupLogPaths(backupPath)[0], query, publication.record.eventId), 1);
    assert.equal(countRows(join(world.stateRoot, "timeline.db"), query, publication.record.eventId), 0);
  });

  it("recovers a durable admission after the producer queue is lost and backs up that event only once", async () => {
    const world = await openCurrentWorld();
    world.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const run = runRecordOf({ seed: 705, enqueuedAt: NOW });
    const captured = captureLogs(world.database);
    world.database.withAuthorityTransaction(repositories => {
      assert.equal(repositories.runs.enqueue(run).state, "inserted");
      createTimelineEmitter({ repository: repositories.timelineEvents, clock: CLOCK })
        .emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Admission before crash" }));
    });
    captured.unbind();
    const [publication] = captured.mutations.splice(0);
    assert.ok(publication?.kind === "append");
    const { eventId } = publication.record;
    const query = "SELECT count(*) AS count FROM timeline_events WHERE run_id=? AND kind='run.queued'";
    assert.equal(countRows(join(world.stateRoot, "timeline.db"), query, run.envelope.runId), 0);

    for (let boot = 0; boot < 2; boot++) {
      const writer = startLogWriter({ statePath: world.authorityPath, root: world.stateRoot, onFault: () => {} });
      try { await writer.ready; }
      finally { await writer.close(); }
    }
    assert.equal(countRows(join(world.stateRoot, "timeline.db"), "SELECT count(*) AS count FROM timeline_events WHERE id=?", eventId), 1);
    world.closeDatabase();
    const { manifests: [manifest] } = await takeStoppedProfileBackupFixture(world.admission, CLOCK);
    assert.ok(manifest);
    const manifestPath = join(world.backupDirectory, `${manifest.backupFileName}.manifest.json`);
    const { backupPath } = await verifyBackupManifestAtPath(world.admission, manifestPath);
    const [timelineCopy] = backupLogPaths(backupPath);
    assert.equal(countRows(timelineCopy, query, run.envelope.runId), 1);
    assert.equal(countRows(timelineCopy, "SELECT count(*) AS count FROM timeline_events WHERE id=?", eventId), 1);
  });
});
