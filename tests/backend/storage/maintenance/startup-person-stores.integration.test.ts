import { composeQueueSummaries } from "../../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail, detailDescriptors } from "../../../../src/backend/app/composition/dashboard/run-detail.js";
import { createRunReadLaneReader } from "../../../../src/backend/runs/queries/item-attempt-history.js";
import { readRunDetail } from "../../../../src/backend/runs/queries/run-detail.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { admitReadLane, openReadLane, prepareReadLaneStart } from "../../../../src/backend/storage/sqlite/read-lane-admission.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { historyArchivePath, writeHistoryArchive } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import { ConfigSnapshotIdSchema, FingerprintSchema, IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { withStoppedMachineStorage } from "../../../../src/backend/app/composition/storage-compose.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { isStartupProfileHeld, startupStandingForProfile } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { OfflineAuthorityRestoreService } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import * as inventory from "../../../../src/backend/storage/maintenance/profile-inventory.js";
import { initialSettingsFileRecord } from "../../../../src/models/config/settings.js";
import { ConfigSnapshotRecordSchema } from "../../../../src/models/config/snapshot.js";
import { AuthorityDatabase as FixtureAuthorityDatabase } from "../../../support/helpers/synthetic-database-admission.js";
import { releaseSeededWriteOwners, seedAtomicWriteOwner } from "../../../support/helpers/timeline-write-fixture.js";
import { fenceWriteFixture } from "../../../support/helpers/write-fence-fixture.js";
import { ATOMIC_WRITE_COMMIT, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING, CONFIG_SNAPSHOT, HASH_A, NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { BOUND_FIXTURE_SIGN_IN, boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { createAuthorityAccountingTestWorld } from "../../../support/helpers/backend/authority-accounting-world.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";

const clock = manualClock(new Date(NOW));
const OPEN = { busyTimeoutMs: 250, migrationOwner: "startup-damage-fixture" };

async function backup(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>, db: AuthorityDatabase) {
  const directory = join(fixture.stateRoot, "backups", "authority");
  const service = new AuthorityBackupService(fixture.admission, db.backup, { directory }, clock);
  const result = await service.request({ trigger: "schema-migration", requiredGeneration: db.getMeta().authorityGeneration });
  expect(result.manifests).toHaveLength(1);
}

function corruptCheckpointOverflow(path: string) {
  const bytes = readFileSync(path);
  const pageSize = bytes.readUInt16BE(16);
  const payload = bytes.indexOf(Buffer.alloc(pageSize - 4, "Z"));
  expect(payload).toBeGreaterThan(0);
  expect(payload % pageSize).toBe(4);
  const pages = bytes.length / pageSize;
  expect(bytes.readUInt32BE(payload - 4)).toBeGreaterThan(0);
  bytes.writeUInt32BE(pages + 1, payload - 4);
  writeFileSync(path, bytes);
  using damaged = new DatabaseSync(path, { readOnly: true });
  expect(() => damaged.prepare("SELECT payload_json FROM run_checkpoints").get()).toThrow(
    expect.objectContaining({ errcode: 11 }),
  );
}

async function bootAndCountRestores(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>) {
  const closed = vi.spyOn(profileBrowserClosure, "probeClosed").mockResolvedValue(undefined);
  const restore = vi.spyOn(OfflineAuthorityRestoreService.prototype, "restoreNewest");
  try {
    await initializeRegisteredPersonStores(fixture.workspace, fixture.lifetime, { primaryDisplay: null }, clock);
    return restore.mock.calls.length;
  } finally { closed.mockRestore(); restore.mockRestore(); }
}

async function seedDamagedCheckpoint(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>, terminal: boolean, damage: "overflow" | "digest" | "two" | "reference" | "write" | "dependent" | "fenced" = "overflow") {
  const damaged = runRecordOf({ seed: 891, enqueuedAt: NOW, claimGeneration: 1 });
  const healthy = runRecordOf({ seed: 892, enqueuedAt: NOW });
  {
    using writer = AuthorityDatabase.open(fixture.admission, { ...OPEN, path: fixture.path }, { clock, credentials: boundProfileCredentials(fixture.admission) });
    writer.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    await backup(fixture, writer);
    writer.authority.runs.enqueue(healthy);
    const seed = (target: typeof damaged, value: unknown) => {
      writer.authority.runs.enqueue(target);
      if (terminal) {
        const ended = testRunService(writer, clock).transition({ commandId: randomUUID(), runId: target.envelope.runId,
          expectedVersion: target.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } });
        expect(ended.state).toBe("applied");
      }
      const run = target.envelope;
      const checkpoint = writer.authority.runCheckpoints.insert({ workflowId: run.workflow, itemId: run.itemId, nodeId: "crm-dates",
        attempt: run.attempt, claimGeneration: target.claimGeneration, runId: run.runId, output: { schemaHash: HASH_A, value },
        descriptorVersion: run.descriptorVersion, contractFingerprint: run.contractFingerprint, implFingerprint: HASH_A, provenance: [], writtenAt: NOW });
      expect(checkpoint.state).toBe("inserted");
    };
    seed(damaged, "Z".repeat(300_000));
    if (damage === "dependent") {
      const { workflow, itemId, attempt, runId } = damaged.envelope;
      seed(runRecordOf({ seed: 895, enqueuedAt: NOW, claimGeneration: 1 }), {
        nodeId: "crm-dates", checkpoint: { workflowId: workflow, itemId, attempt, runId, claimGeneration: damaged.claimGeneration },
      });
    }
    if (damage === "write" || damage === "fenced") {
      const { OBSERVED_PRESENT_WRITE_INTENT } = createAuthorityAccountingTestWorld();
      expect(writer.authority.writeIntents.recordObservedPresent(damage === "fenced" ? OBSERVED_PRESENT_WRITE_INTENT : { ...OBSERVED_PRESENT_WRITE_INTENT,
        workflowId: damaged.envelope.workflow, itemId: damaged.envelope.itemId }).state).toBe("recorded-observed-present");
    }
    if (damage === "two") seed(runRecordOf({ seed: 894, enqueuedAt: NOW, claimGeneration: 1 }), "Q".repeat(300_000));
  }
  fixture.admission.release();
  fixture.machine.release();
  if (damage !== "overflow") {
    const bytes = readFileSync(fixture.path);
    for (const marker of damage === "two" ? ["Z", "Q"] : ["Z"]) {
      const offset = bytes.indexOf(Buffer.alloc(512, marker));
      expect(offset).toBeGreaterThan(0);
      bytes[offset + 256] = 89;
    }
    if (damage === "reference") {
      const at = bytes.indexOf('"nodeId":"crm-dates","outputDigest"');
      expect(at).toBeGreaterThan(0);
      bytes[at + '"nodeId":"'.length] = 100;
    }
    writeFileSync(fixture.path, bytes);
  } else corruptCheckpointOverflow(fixture.path);
  return { damaged, healthy };
}

it("refuses a changed write receipt alongside confined checkpoint damage", async () => {
  const fixture = await createBoundProfileFixture();
  const { profileId } = fixture.admission.profileBinding;
  try {
    await seedDamagedCheckpoint(fixture, true, "fenced");
    const bytes = readFileSync(fixture.path);
    const at = bytes.indexOf("receipt-seen-during-recovery");
    expect(at).toBeGreaterThan(0);
    bytes[at] = 82;
    writeFileSync(fixture.path, bytes);
    expect(await bootAndCountRestores(fixture)).toBe(0);
    expect(startupStandingForProfile(fixture.lifetime, profileId)).toMatchObject({ standing: "held", code: "STORAGE_STOPPED_STORE_WITNESS_REFUSED" });
  } finally { await fixture.close(); }
});

it.each(["digest", "fenced"] as const)("keeps a damaged run on the live database and still reads a healthy run added after backup (%s)", async damage => {
  const fixture = await createBoundProfileFixture();
  const { profileId } = fixture.admission.profileBinding;
  try {
    const { damaged, healthy } = await seedDamagedCheckpoint(fixture, true, damage);
    const before = readFileSync(fixture.path);
    await withStoppedMachineStorage(fixture.workspace, fixture.lifetime, async machine => {
      expect(AuthorityDatabase.stopped.classifyStartupFailure(machine, profileId)).toEqual({ kind: "confined-run" });
      AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup(machine, profileId);
    });
    expect(readFileSync(fixture.path)).toEqual(before);
    const inode = statSync(fixture.path).ino;
    expect(await bootAndCountRestores(fixture)).toBe(0);
    expect(isStartupProfileHeld(fixture.lifetime, profileId)).toBe(false);
    expect(statSync(fixture.path).ino).toBe(inode);
    const machine = acquireEntrypointAdmission(fixture.workspace, "exclusive", fixture.lifetime);
    using _machine = { [Symbol.dispose]() { machine.release(); } };
    const profile = machine.profiles.admitProfile(profileId);
    try {
      using database = AuthorityDatabase.open(profile, { ...OPEN, path: fixture.path },
        { clock, credentials: createCredentialStore({ admission: profile, stateRoot: profile.stateRoot }) });
      const run = damaged.envelope;
      database.dashboard.registerRunSearchDeclarations([{ workflow: run.workflow, version: run.descriptorVersion,
        contractFingerprint: run.contractFingerprint, subjectProjection: null }]);
      expect(database.dashboard.rebuildRunSearchIndex({ restart: true, limit: 10 })).toMatchObject({ state: "published", rowCount: 2 });
      expect(database.authority.runs.get(healthy.envelope.runId)?.envelope.runId).toBe(healthy.envelope.runId);
      const lane = admitReadLane(prepareReadLaneStart(profile, database, "navigation"));
      try {
        using native = openReadLane(lane, 250).native;
        const peer = runRecordOf({ seed: 893, enqueuedAt: NOW });
        database.authority.runs.enqueue(peer);
        expect(native.authority.runs.get(peer.envelope.runId)?.envelope.runId).toBe(peer.envelope.runId);
        expect(() => native.authority.runs.get(damaged.envelope.runId)).toThrow(/Run unreadable/u);
      } finally { lane.admission.release(); }
      const { workflow, itemId, runId } = damaged.envelope;
      expect(() => database.authority.runCheckpoints.listByItem(workflow, itemId, runId)).toThrow(/Run unreadable/u);
      const reader = createRunReadLaneReader(database);
      const projection = createOperatorProjection({ stateRoot: fixture.stateRoot, clock, database, reader,
        appVersion: "0.0.0", descriptorSetHash: FingerprintSchema.parse(HASH_A), ledger: createTransactionHistory(database.authority), descriptors: detailDescriptors });
      const deps = createOperatorRunDetail({ database, projection, stateRoot: fixture.stateRoot, runReader: reader,
        canonical: { database, reader, descriptors: detailDescriptors } });
      await expect(readRunDetail(deps, damaged.envelope.runId)).rejects.toMatchObject({ code: "RUN_UNREADABLE" });
      await expect(readRunDetail(deps, healthy.envelope.runId)).resolves.toMatchObject({ runId: healthy.envelope.runId });
    } finally { profile.release(); }
  } finally { await fixture.close(); }
});

async function archiveRun(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>) {
  const source = await createBoundProfileFixture();
  try {
    using writer = AuthorityDatabase.open(source.admission, { ...OPEN, path: source.path },
      { clock, credentials: boundProfileCredentials(source.admission) });
    const configSnapshotId = ConfigSnapshotIdSchema.parse(randomUUID());
    writer.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, configSnapshotId });
    const archived = runRecordOf({ seed: 896, enqueuedAt: NOW });
    archived.envelope.configSnapshotId = configSnapshotId;
    writer.authority.runs.enqueue(archived);
    const path = historyArchivePath(fixture.stateRoot);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    using native = new DatabaseSync(source.path, { readOnly: true });
    const counts = writeHistoryArchive(native, path, fixture.admission.profileBinding, { at: IsoInstantSchema.parse(NOW) });
    chmodSync(path, 0o600);
    expect(counts.run_search).toBe(1);
    return archived.envelope.runId;
  } finally { await source.close(); }
}

function commitPeerRun(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>, profileId: string) {
  const machine = acquireEntrypointAdmission(fixture.workspace, "exclusive", fixture.lifetime);
  using _machine = { [Symbol.dispose]() { machine.release(); } };
  const profile = machine.profiles.admitProfile(profileId);
  using _profile = { [Symbol.dispose]() { profile.release(); } };
  using peer = AuthorityDatabase.open(profile, { ...OPEN, path: fixture.path },
    { clock, credentials: createCredentialStore({ admission: profile, stateRoot: profile.stateRoot }) });
  peer.authority.runs.enqueue(runRecordOf({ seed: 897, enqueuedAt: NOW }));
}

it.each([["digest", "confined"], ["overflow", "corrupt"]] as const)("classifies %s as %s before and after a peer commit", async (damage, kind) => {
  const { inspectNativeAuthority } = await import("../../../../src/backend/storage/sqlite/authority-inspection.js");
  const { inspectRunDamage } = await import("../../../../src/backend/storage/sqlite/authority-run-damage.js");
  const fixture = await createBoundProfileFixture();
  try {
    const { profileId } = fixture.admission.profileBinding;
    const { damaged } = await seedDamagedCheckpoint(fixture, true, damage);
    using reader = new DatabaseSync(fixture.path, { readOnly: true, enableForeignKeyConstraints: true });
    const expected = damage === "digest" ? { kind, runId: damaged.envelope.runId } : { kind };
    const check = (stage: string) => {
      reader.exec("BEGIN");
      try { expect(inspectRunDamage(reader, () => inspectNativeAuthority(reader)), stage).toMatchObject(expected); }
      finally { reader.exec("ROLLBACK"); }
    };
    check("before peer commit");
    const version = reader.prepare("PRAGMA data_version").get()?.data_version;
    if (damage === "digest") commitPeerRun(fixture, profileId);
    else {
      using peer = new DatabaseSync(fixture.path);
      peer.exec(`PRAGMA user_version=${String(reader.prepare("PRAGMA user_version").get()?.user_version)}`);
    }
    expect(reader.prepare("PRAGMA data_version").get()?.data_version).not.toBe(version);
    check("after peer commit");
  } finally { await fixture.close(); }
});

function summaryDay(database: AuthorityDatabase, stateRoot: string) {
  const reader = createRunReadLaneReader(database);
  const summaries = composeQueueSummaries(database);
  const queue = vi.fn(summaries.queue.bind(summaries));
  const projection = createOperatorProjection({
    stateRoot, database, clock, workerMembers: () => [], appVersion: "0.0.0", descriptorSetHash: FingerprintSchema.parse(HASH_A),
    ledger: createTransactionHistory(database.authority), descriptors: detailDescriptors,
    reader: {
      read: reader.read.bind(reader), list: reader.list.bind(reader), withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader),
      summaries: { ...summaries, queue, activity: () => { throw new Error("unexpected activity read"); } },
    },
  });
  const detail = createOperatorRunDetail({ database, projection, stateRoot, runReader: reader,
    canonical: { database, reader, descriptors: detailDescriptors } });
  return { queue, detail, rows: () => projection.buildDashboardDayWire(searchPartitionDay(new Date(NOW))).queueSurfaces };
}

it("keeps an unreadable identity beside healthy runs on cold and incremental Queue days after a peer write", async () => {
  const fixture = await createBoundProfileFixture();
  const { profileId } = fixture.admission.profileBinding;
  try {
    const { damaged, healthy } = await seedDamagedCheckpoint(fixture, true, "digest");
    const machine = acquireEntrypointAdmission(fixture.workspace, "exclusive", fixture.lifetime);
    using _machine = { [Symbol.dispose]() { machine.release(); } };
    const profile = machine.profiles.admitProfile(profileId);
    using _profile = { [Symbol.dispose]() { profile.release(); } };
    const credentials = createCredentialStore({ admission: profile, stateRoot: profile.stateRoot });
    const open = () => AuthorityDatabase.open(profile, { ...OPEN, path: fixture.path }, { clock, credentials });
    using database = open();
    using peer = open();
    const day = summaryDay(database, fixture.stateRoot);
    const unreadable = { runId: damaged.envelope.runId, itemId: damaged.envelope.itemId, status: "cancelled",
      title: "Run unreadable", actions: [], availableSections: [], pipeline: [] };
    const before = day.rows();
    expect(before).toMatchObject([unreadable, { runId: healthy.envelope.runId, status: "queued" }]);
    expect(day.queue).toHaveBeenCalled();
    day.queue.mockClear();
    const added = runRecordOf({ seed: 897, enqueuedAt: NOW });
    peer.authority.runs.enqueue(added);
    const after = day.rows();
    expect(day.queue).toHaveBeenCalledWith(expect.objectContaining({ workflow: added.envelope.workflow, limit: 1 }));
    expect(after).toMatchObject([unreadable, before[1], { runId: added.envelope.runId }]);
    expect(summaryDay(database, fixture.stateRoot).rows()).toEqual(after);
    await expect(readRunDetail(day.detail, healthy.envelope.runId)).resolves.toMatchObject({ runId: healthy.envelope.runId });
    await expect(readRunDetail(day.detail, damaged.envelope.runId)).rejects.toMatchObject({ code: "RUN_UNREADABLE" });
    expect(() => database.authority.runs.get(damaged.envelope.runId)).toThrow(/Run unreadable/u);
  } finally { await fixture.close(); }
});

it("reads live and archived runs after a peer commit while refusing the damaged run", async () => {
  const fixture = await createBoundProfileFixture();
  const { profileId } = fixture.admission.profileBinding;
  try {
    const archivedId = await archiveRun(fixture);
    const { damaged, healthy } = await seedDamagedCheckpoint(fixture, true, "digest");
    const machine = acquireEntrypointAdmission(fixture.workspace, "exclusive", fixture.lifetime);
    using _machine = { [Symbol.dispose]() { machine.release(); } };
    const profile = machine.profiles.admitProfile(profileId);
    using _profile = { [Symbol.dispose]() { profile.release(); } };
    const credentials = createCredentialStore({ admission: profile, stateRoot: profile.stateRoot });
    const open = () => AuthorityDatabase.open(profile, { ...OPEN, path: fixture.path }, { clock, credentials });
    using owner = open();
    const history = owner.history.dashboardHistory();
    expect(history).not.toBe(owner);
    using peer = open();
    const added = runRecordOf({ seed: 897, enqueuedAt: NOW });
    peer.authority.runs.enqueue(added);
    history.withAuthorityReadSnapshot(() => {
      for (const id of [healthy.envelope.runId, archivedId, added.envelope.runId])
        expect(history.authority.runs.get(id)?.envelope.runId).toBe(id);
      expect(() => history.authority.runs.get(damaged.envelope.runId)).toThrow(/Run unreadable/u);
    });
  } finally { await fixture.close(); }
});

it.each(["nonterminal", "two", "reference", "write", "dependent"] as const)("holds unconfined checkpoint damage (%s)", async damage => {
  const fixture = await createBoundProfileFixture();
  const { profileId } = fixture.admission.profileBinding;
  try {
    await seedDamagedCheckpoint(fixture, damage !== "nonterminal", damage === "nonterminal" ? "digest" : damage);
    expect(await bootAndCountRestores(fixture)).toBe(0);
    expect(isStartupProfileHeld(fixture.lifetime, profileId)).toBe(true);
  } finally { await fixture.close(); }
});

it.each(["terminal", "non-terminal"] as const)("holds the person without restoring for checkpoint damage on a %s run", async state => {
  const fixture = await createBoundProfileFixture();
  const { profileId } = fixture.admission.profileBinding;
  try {
    await seedDamagedCheckpoint(fixture, state === "terminal");
    const inode = statSync(fixture.path).ino;
    const bytes = readFileSync(fixture.path);
    await expect(withStoppedMachineStorage(fixture.workspace, fixture.lifetime, async machine =>
      AuthorityDatabase.stopped.classifyStartupFailure(machine, profileId))).rejects.toThrow();
    expect(await bootAndCountRestores(fixture)).toBe(0);
    expect(startupStandingForProfile(fixture.lifetime, profileId)).toMatchObject({
      standing: "held", step: "repair", code: "STORAGE_AUTOMATIC_REPAIR_REFUSED",
    });
    expect(statSync(fixture.path).ino).toBe(inode);
    expect(readFileSync(fixture.path)).toEqual(bytes);
  } finally { await fixture.close(); }
});

it.each(["missing", "unopenable"] as const)("holds a %s person database when current write evidence cannot be read", async kind => {
  const fixture = await createBoundProfileFixture(), { profileId } = fixture.admission.profileBinding;
  try {
    {
      using writer = AuthorityDatabase.open(fixture.admission, { ...OPEN, path: fixture.path }, { clock, credentials: boundProfileCredentials(fixture.admission) });
      await backup(fixture, writer);
    }
    rmSync(join(fixture.machine.stateRoot, "machine", `stopped-store-${profileId}.json`));
    fixture.admission.release();
    fixture.machine.release();
    if (kind === "missing") rmSync(fixture.path);
    else writeFileSync(fixture.path, Buffer.alloc(8_192, 0x5a));
    await bootAndCountRestores(fixture);
    const standing = startupStandingForProfile(fixture.lifetime, profileId);
    expect(standing).toMatchObject({
      standing: "held", step: "repair", code: "STORAGE_STOPPED_STORE_WITNESS_REFUSED",
    });
    if (kind === "missing") {
      expect(standing).toMatchObject({ cause: { message: "stopped-store-witness-missing" } });
      expect(() => statSync(fixture.path)).toThrow(expect.objectContaining({ code: "ENOENT" }));
    } else expect(readFileSync(fixture.path)).toEqual(Buffer.alloc(8_192, 0x5a));
  } finally { await fixture.close(); }
});

function parkAndDelete(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>, db: AuthorityDatabase) {
  const resolved = resolveConfigWithProvenance(initialSettingsFileRecord().settings, { primaryDisplay: null }, clock,
    { stateRoot: fixture.stateRoot, artifactRoot: fixture.admission.artifactRoot });
  const snapshot = ConfigSnapshotRecordSchema.parse({ ...CONFIG_SNAPSHOT, config: resolved.config, fingerprint: resolved.fingerprint, provenance: resolved.provenance });
  seedAtomicWriteOwner(db, { ...ATOMIC_WRITE_COMMIT, transaction: { ...ATOMIC_WRITE_COMMIT.transaction, configFingerprint: snapshot.fingerprint } }, fixture.path, { preferredPoolIndex: 2, snapshot });
  fenceWriteFixture(db, { intent: WRITE_INTENT_ATTEMPTING, attempt: WRITE_ATTEMPT }, fixture.path);
  releaseSeededWriteOwners(db, "2026-10-21T12:00:00.000Z");
  expect(db.authority.writeIntents.get(WRITE_INTENT_ATTEMPTING.writeIntentId)?.status).toBe("parked");
  const other = runRecordOf({ seed: 893, enqueuedAt: NOW });
  const deleted = other.envelope.runId, service = testRunService(db, clock);
  db.authority.runs.enqueue({ ...other, envelope: { ...other.envelope, configFingerprint: snapshot.fingerprint } });
  expect(service.transition({ commandId: randomUUID(), runId: deleted, expectedVersion: other.version,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } }).state).toBe("applied");
  expect(service.delete({ commandId: randomUUID(), runId: deleted, expectedVersion: other.version + 1 }).state).toBe("deleted");
  return deleted;
}

it.each(["missing", "unopenable", "older-backup", "interrupted-restore"] as const)("checks the last committed UNKNOWN and tombstone after loss (%s)", async kind => {
  const fixture = await createBoundProfileFixture(), { profileId } = fixture.admission.profileBinding;
  const census = vi.spyOn(inventory, "probeAutomaticRestoreBrowsersClosed").mockResolvedValue(undefined);
  try {
    let deleted: string;
    {
      using writer = FixtureAuthorityDatabase.open({ ...OPEN, path: fixture.path }, { clock });
      if (kind === "older-backup") await backup(fixture, writer);
      deleted = parkAndDelete(fixture, writer);
      if (kind !== "older-backup") await backup(fixture, writer);
    }
    fixture.admission.release();
    fixture.machine.release();
    if (kind === "unopenable") writeFileSync(fixture.path, Buffer.alloc(8_192, 0x5a));
    else rmSync(fixture.path);
    if (kind === "interrupted-restore") {
      const journal = join(fixture.workspace, ".tracker", "control", "journal.json"), unlink = fs.unlinkSync;
      const fault = vi.spyOn(fs, "unlinkSync").mockImplementation(path => {
        if (String(path) === journal) throw new Error("fixture-interrupt-journal-removal");
        unlink(path);
      });
      syncBuiltinESMExports();
      try {
        await expect(bootAndCountRestores(fixture)).rejects.toThrow();
        expect(existsSync(journal)).toBe(true);
      } finally { fault.mockRestore(); syncBuiltinESMExports(); }
      expect(await bootAndCountRestores(fixture)).toBe(0);
      expect(existsSync(journal)).toBe(false);
    } else expect(await bootAndCountRestores(fixture)).toBe(1);
    const standing = startupStandingForProfile(fixture.lifetime, profileId);
    if (kind === "older-backup") {
      expect(standing).toMatchObject({ standing: "held", code: "STORAGE_AUTOMATIC_REPAIR_REFUSED" });
      expect(() => statSync(fixture.path)).toThrow(expect.objectContaining({ code: "ENOENT" }));
      return;
    }
    expect(standing?.standing).toBe("open");
    using restored = new DatabaseSync(fixture.path, { readOnly: true });
    const { runId, writeIntentId } = WRITE_INTENT_ATTEMPTING;
    expect(restored.prepare("SELECT status FROM write_intents WHERE id=?").get(writeIntentId)).toMatchObject({ status: "parked" });
    expect(restored.prepare("SELECT id FROM write_attempts WHERE intent_id=?").all(writeIntentId)).toEqual([{ id: WRITE_ATTEMPT.writeAttemptId }]);
    expect(restored.prepare("SELECT state FROM runs WHERE id=?").get(runId)).toMatchObject({ state: "parked-write" });
    expect(restored.prepare("SELECT run_id FROM deleted_runs WHERE run_id=?").get(deleted)).toBeDefined();
    expect(restored.prepare("SELECT id FROM runs WHERE id=?").get(deleted)).toBeUndefined();
  } finally { census.mockRestore(); await fixture.close(); }
});

it.each(["missing", "stale", "tampered"] as const)("refuses writable admission with a %s stopped-store witness", async kind => {
  const fixture = await createBoundProfileFixture(), { profileId } = fixture.admission.profileBinding;
  try {
    const path = join(fixture.machine.stateRoot, "machine", `stopped-store-${profileId}.json`);
    const prior = readFileSync(path);
    {
      using writer = AuthorityDatabase.open(fixture.admission, { ...OPEN, path: fixture.path }, { clock, credentials: boundProfileCredentials(fixture.admission) });
      writer.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    }
    if (kind === "missing") rmSync(path);
    else writeFileSync(path, kind === "stale" ? prior : "{}");
    expect(() => fixture.machine.profiles.admitProfile(profileId)).toThrow(/stopped-store-witness/u);
  } finally { await fixture.close(); }
});

function removeCheckpointedStore(path: string) {
  {
    using checkpoint = new DatabaseSync(path);
    expect(checkpoint.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
  }
  for (const suffix of ["-wal", "-shm", "-journal"]) expect(existsSync(path + suffix)).toBe(false);
  rmSync(path);
}

it.each(["intact", "lost"] as const)("reconciles an interrupted commit only with the %s database present", async kind => {
  const fixture = await createBoundProfileFixture(), { profileId } = fixture.admission.profileBinding;
  try {
    const witness = join(fixture.machine.stateRoot, "machine", `stopped-store-${profileId}.json`);
    {
      using writer = FixtureAuthorityDatabase.open({ ...OPEN, path: fixture.path }, { clock });
      await backup(fixture, writer);
      const rename = fs.renameSync;
      const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to) === witness) throw new Error("fixture-interrupt-witness-publication");
        rename(from, to);
      });
      syncBuiltinESMExports();
      try {
        expect(() => writer.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT)).toThrow("fixture-interrupt-witness-publication");
      } finally { fault.mockRestore(); syncBuiltinESMExports(); }
      expect(writer.authority.runtimeConfig.get()?.configFingerprint).toBe(CONFIG_SNAPSHOT.fingerprint);
    }
    expect(() => fixture.machine.profiles.admitProfile(profileId)).toThrow("stopped-store-witness-stale");
    fixture.admission.release();
    fixture.machine.release();
    if (kind === "lost") removeCheckpointedStore(fixture.path);
    expect(await bootAndCountRestores(fixture)).toBe(0);
    const standing = startupStandingForProfile(fixture.lifetime, profileId);
    if (kind === "lost") {
      expect(standing).toMatchObject({ standing: "held", code: "STORAGE_STOPPED_STORE_WITNESS_REFUSED" });
      expect(existsSync(fixture.path)).toBe(false);
    } else expect(standing?.standing).toBe("open");
  } finally { await fixture.close(); }
});

it("keeps an enrolled person held after both proof files disappear while another person opens", async () => {
  const first = await createBoundProfileFixture(), { profileId } = first.admission.profileBinding;
  try {
    createProfileRegistry(first.machine).advanceSession(null);
    const witness = join(first.machine.stateRoot, "machine", `stopped-store-${profileId}.json`);
    first.admission.release();
    first.machine.release();
    const second = await createBoundProfileFixture({ workspace: first.workspace, lifetime: first.lifetime, email: `second-${BOUND_FIXTURE_SIGN_IN.email}` });
    const other = second.admission.profileBinding.profileId;
    await second.closeController();
    rmSync(witness);
    rmSync(join(first.workspace, ".tracker", "control", `stopped-store-${profileId}.pin`));
    expect(await bootAndCountRestores(first)).toBe(0);
    expect(startupStandingForProfile(first.lifetime, profileId)).toMatchObject({ standing: "held", code: "STORAGE_STOPPED_STORE_WITNESS_REFUSED" });
    expect(startupStandingForProfile(first.lifetime, other)?.standing).toBe("open");
    expect(existsSync(witness)).toBe(false);
  } finally { await first.close(); }
});

it.each(["absent", "malformed", "foreign"] as const)("holds writable admission and lost-store recovery with an %s enrollment marker", async kind => {
  const fixture = await createBoundProfileFixture(), { profileId } = fixture.admission.profileBinding;
  const marker = join(fixture.workspace, ".tracker", "control", `stopped-store-${profileId}.enrolled`);
  try {
    {
      using writer = FixtureAuthorityDatabase.open({ ...OPEN, path: fixture.path }, { clock });
      await backup(fixture, writer);
    }
    const bytes = kind === "foreign" ? randomUUID() : profileId + "\n";
    if (kind === "absent") rmSync(marker);
    else writeFileSync(marker, bytes);
    const refusal = { code: "STORAGE_STOPPED_STORE_WITNESS_REFUSED", message: "stopped-store-witness-enrollment" };
    expect(() => fixture.machine.profiles.admitProfile(profileId)).toThrow(expect.objectContaining(refusal));
    fixture.admission.release();
    fixture.machine.release();
    removeCheckpointedStore(fixture.path);
    expect(await bootAndCountRestores(fixture)).toBe(0);
    expect(startupStandingForProfile(fixture.lifetime, profileId)).toMatchObject({ standing: "held", code: refusal.code, cause: refusal });
    expect(existsSync(fixture.path)).toBe(false);
    if (kind === "absent") expect(existsSync(marker)).toBe(false);
    else expect(readFileSync(marker, "utf8")).toBe(bytes);
  } finally { await fixture.close(); }
});

it.each(["missing", "invalid"] as const)("refuses a readable restore before journaling with a %s witness and opens the other person", async kind => {
  const other = await createBoundProfileFixture(), otherId = other.admission.profileBinding.profileId;
  try {
    createProfileRegistry(other.machine).advanceSession(null);
    other.admission.release();
    other.machine.release();
    const { workspace, lifetime } = other;
    const fixture = await createBoundProfileFixture({ workspace, lifetime, email: `second-${BOUND_FIXTURE_SIGN_IN.email}` });
    const { admission, path, stateRoot } = fixture, { profileId } = admission.profileBinding;
    const control = join(workspace, ".tracker", "control"), machine = join(fixture.machine.stateRoot, "machine");
    try {
      const credentials = boundProfileCredentials(admission);
      {
        using writer = AuthorityDatabase.open(admission, { ...OPEN, path }, { clock, credentials });
        await backup(fixture, writer);
        writer.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
      }
      const service = new OfflineAuthorityRestoreService(profileBrowserClosure, admission, { authorityPath: path,
        suspectDirectory: join(stateRoot, "backups", "suspects"), busyTimeoutMs: 250,
        processLockRoot: join(workspace, rebuildRuntimeIsolation.processLockRoot) }, async () => undefined, clock, undefined, credentials);
      const witness = join(machine, `stopped-store-${profileId}.json`);
      if (kind === "missing") rmSync(witness);
      else writeFileSync(witness, "{}");
      const originals = [path, join(machine, "profiles.json"), join(control, "profile-registry.json")].map(file => ({ file, bytes: readFileSync(file) }));
      await expect(service.restoreNewest(admission.machine.acquireOfflineMaintenance())).rejects.toMatchObject({ code: "STORAGE_STOPPED_STORE_WITNESS_REFUSED" });
      for (const { file, bytes } of originals) expect(readFileSync(file).equals(bytes)).toBe(true);
      expect(existsSync(join(control, "journal.json"))).toBe(false);
      expect(existsSync(join(control, `automatic-repair-${profileId}.json`))).toBe(false);
    } finally { await fixture.closeController(); }
    expect(await bootAndCountRestores(other)).toBe(0);
    expect(startupStandingForProfile(lifetime, otherId)?.standing).toBe("open");
    expect(startupStandingForProfile(lifetime, profileId)?.standing).toBe("held");
  } finally { await other.close(); }
});
