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
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { withStoppedMachineStorage } from "../../../../src/backend/app/composition/storage-compose.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { isStartupProfileHeld, startupStandingForProfile } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { OfflineAuthorityRestoreService } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT, HASH_A, NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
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

async function seedDamagedCheckpoint(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>, terminal: boolean, damage: "overflow" | "digest" | "two" | "reference" | "write" | "dependent" = "overflow") {
  const damaged = runRecordOf({ seed: 891, enqueuedAt: NOW, claimGeneration: 1 });
  const healthy = runRecordOf({ seed: 892, enqueuedAt: NOW });
  {
    using writer = AuthorityDatabase.open(fixture.admission, { ...OPEN, path: fixture.path }, clock, undefined, undefined, undefined,
      boundProfileCredentials(fixture.admission));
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
    if (damage === "write") {
      const { OBSERVED_PRESENT_WRITE_INTENT } = createAuthorityAccountingTestWorld();
      expect(writer.authority.writeIntents.recordObservedPresent({ ...OBSERVED_PRESENT_WRITE_INTENT,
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

it("keeps a damaged run on the live database and still reads a healthy run added after backup", async () => {
  const fixture = await createBoundProfileFixture();
  const { profileId } = fixture.admission.profileBinding;
  try {
    const { damaged, healthy } = await seedDamagedCheckpoint(fixture, true, "digest");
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
      using database = AuthorityDatabase.open(profile, { ...OPEN, path: fixture.path }, clock, undefined, undefined, undefined,
        createCredentialStore({ admission: profile, stateRoot: profile.stateRoot }));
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
    using writer = AuthorityDatabase.open(source.admission, { ...OPEN, path: source.path }, clock, undefined, undefined, undefined,
      boundProfileCredentials(source.admission));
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
  using peer = AuthorityDatabase.open(profile, { ...OPEN, path: fixture.path }, clock, undefined, undefined, undefined,
    createCredentialStore({ admission: profile, stateRoot: profile.stateRoot }));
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
    const open = () => AuthorityDatabase.open(profile, { ...OPEN, path: fixture.path }, clock, undefined, undefined, undefined, credentials);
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
    const open = () => AuthorityDatabase.open(profile, { ...OPEN, path: fixture.path }, clock, undefined, undefined, undefined, credentials);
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
      using writer = AuthorityDatabase.open(fixture.admission, { ...OPEN, path: fixture.path }, clock, undefined, undefined, undefined,
        boundProfileCredentials(fixture.admission));
      await backup(fixture, writer);
    }
    fixture.admission.release();
    fixture.machine.release();
    if (kind === "missing") rmSync(fixture.path);
    else writeFileSync(fixture.path, Buffer.alloc(8_192, 0x5a));
    await bootAndCountRestores(fixture);
    const standing = startupStandingForProfile(fixture.lifetime, profileId);
    expect(standing).toMatchObject({
      standing: "held", step: "repair", code: "STORAGE_AUTOMATIC_REPAIR_REFUSED",
    });
    if (kind === "missing") {
      expect(standing).toMatchObject({ cause: { cause: { cause: { message: "profile-database-binding-required" } } } });
      expect(() => statSync(fixture.path)).toThrow(expect.objectContaining({ code: "ENOENT" }));
    } else expect(readFileSync(fixture.path)).toEqual(Buffer.alloc(8_192, 0x5a));
  } finally { await fixture.close(); }
});
