import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import fs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { readAuthorityRestoreJournal } from "../../../../src/backend/storage/admission/installation-recovery.js";
import { assertReadableStore, requireStoreWitness, storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { withStoppedMachineStorage } from "../../../../src/backend/app/composition/storage-compose.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { startupStandingForProfile } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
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
import { assertFullProof, assertSettlement } from "../../../support/fixtures/storage/authority-witness-settlement.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { BOUND_FIXTURE_SIGN_IN, boundProfileCredentials, createBoundProfileFixture, signInBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { runtimeLifetimeLock } from "../../../support/helpers/backend/runtime-lifetime.js";

const nativeWitnessReads = { DatabaseSync, StatementSync };
const clock = manualClock(new Date(NOW));
const OPEN = { busyTimeoutMs: 250, migrationOwner: "startup-damage-fixture" };

async function interruptedWorkspacePublication() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "relay-workspace-restart-")));
  onTestFinished(() => rmSync(workspace, { recursive: true }));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(workspace, name));
  const lifetime = await runtimeLifetimeLock(), machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  mkdirSync(join(workspace, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  const runtime = composeProfileRuntime({ admission: machine, hostFacts: { primaryDisplay: null }, clock });
  const intentPath = join(workspace, ".tracker", "control", "profile-publication.json");
  const rename = fs.renameSync, interrupted = new Error("fixture stopped before workspace operation deletion");
  const fault = vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
    if (String(destination) === intentPath && readFileSync(source, "utf8").includes('"kind":"delete"')) throw interrupted;
    rename(source, destination);
  });
  syncBuiltinESMExports();
  try {
    try {
      expect(() => runtime.storage.session.openInstallationPerson({ at: NOW, createWorkspace: true })).toThrow(interrupted.message);
    } finally { fault.mockRestore(); syncBuiltinESMExports(); }
    const registry = machine.readProfileRegistry(), [row] = registry.profiles, operations = machine.machine.readProfileOperations();
    if (row === undefined) throw new Error("fixture workspace publication missing");
    expect(registry.activeProfileId).toBeNull();
    expect(row).toMatchObject({ registration: { workspace: true }, duoState: "not-set-up", lifecycle: "ready" });
    expect(operations).toMatchObject([{ kind: "sign-up", workspace: true, phase: "publishing", profileId: row.profileId, operationId: row.registration.operationId }]);
    expect(existsSync(intentPath)).toBe(false);
    return { workspace, registry, row, stateRoot: machine.stateRoot, intentPath };
  } finally {
    await runtime.logout.close();
    machine.release();
    await lifetime.close();
  }
}

it("settles a published blank workspace during cold startup before settings admission", async () => {
  const fixture = await interruptedWorkspacePublication(), lifetime = await runtimeLifetimeLock();
  const closed = vi.spyOn(profileBrowserClosure, "probeClosed").mockResolvedValue(undefined);
  try { await initializeRegisteredPersonStores(fixture.workspace, lifetime, { primaryDisplay: null }, clock); }
  finally { closed.mockRestore(); }
  expect(startupStandingForProfile(lifetime, fixture.row.profileId)).toEqual({ standing: "open" });
  const machine = acquireEntrypointAdmission(fixture.workspace, "exclusive", lifetime);
  const runtime = composeProfileRuntime({ admission: machine, hostFacts: { primaryDisplay: null }, clock });
  try {
    expect(machine.machine.readProfileOperations()).toEqual([]);
    expect(machine.readProfileRegistry()).toEqual(fixture.registry);
    expect(existsSync(fixture.intentPath)).toBe(false);
    expect(runtime.storage.session.openInstallationPerson({ at: NOW })).toMatchObject({ state: "active", profileId: fixture.row.profileId });
  } finally {
    await runtime.logout.close();
    machine.release();
    await lifetime.close();
  }
});

it("preserves a published workspace operation when its protected credential file is missing at cold startup", async () => {
  const fixture = await interruptedWorkspacePublication(), lifetime = await runtimeLifetimeLock();
  const protectedPath = join(fixture.stateRoot, "profiles", fixture.row.profileId, "credentials", "protected.json");
  const machineRoot = join(fixture.stateRoot, "machine");
  const operationsPath = join(machineRoot, "operations");
  const registryPath = join(machineRoot, "profiles.json");
  const witnessPath = join(fixture.workspace, ".tracker", "control", "profile-registry.json");
  const readOperations = () => readdirSync(operationsPath).sort().map(name => ({ name, bytes: readFileSync(join(operationsPath, name)) }));
  try {
    const operations = readOperations(), registry = readFileSync(registryPath), witness = readFileSync(witnessPath);
    rmSync(protectedPath);
    await expect(initializeRegisteredPersonStores(fixture.workspace, lifetime, { primaryDisplay: null }, clock)).rejects.toMatchObject({
      code: "STORAGE_AUTOMATIC_REPAIR_REFUSED", cause: { code: "CREDENTIAL_UNAVAILABLE" },
    });
    lifetime.assertHeld();
    expect(readOperations()).toEqual(operations);
    expect(readFileSync(registryPath)).toEqual(registry);
    expect(readFileSync(witnessPath)).toEqual(witness);
    expect(existsSync(fixture.intentPath)).toBe(false);
    expect(existsSync(protectedPath)).toBe(false);
  } finally { await lifetime.close(); }
});

type BoundFixture = Awaited<ReturnType<typeof createBoundProfileFixture>>;

async function backup(fixture: Pick<BoundFixture, "admission" | "stateRoot">, db: AuthorityDatabase, backupClock = clock) {
  const directory = join(fixture.stateRoot, "backups", "authority");
  const service = new AuthorityBackupService(fixture.admission, db.backup, { directory }, backupClock);
  const result = await service.request({ trigger: "schema-migration", requiredGeneration: db.getMeta().authorityGeneration });
  expect(result.manifests).toHaveLength(1);
  const [manifest] = result.manifests;
  if (!manifest) throw new Error("fixture-backup-manifest-missing");
  return manifest;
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

async function seedDamagedCheckpoint(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>, terminal: boolean) {
  const damaged = runRecordOf({ seed: 891, enqueuedAt: NOW, claimGeneration: 1 });
  const healthy = runRecordOf({ seed: 892, enqueuedAt: NOW });
  {
    using writer = AuthorityDatabase.open(fixture.admission, { ...OPEN, path: fixture.path }, { clock, credentials: boundProfileCredentials(fixture.admission) });
    writer.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    await backup(fixture, writer);
    writer.authority.runs.enqueue(damaged);
    writer.authority.runs.enqueue(healthy);
    if (terminal) {
      const ended = testRunService(writer, clock).transition({ commandId: randomUUID(), runId: damaged.envelope.runId,
        expectedVersion: damaged.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } });
      expect(ended.state).toBe("applied");
    }
    const run = damaged.envelope;
    const checkpoint = writer.authority.runCheckpoints.insert({ workflowId: run.workflow, itemId: run.itemId, nodeId: "crm-dates",
      attempt: run.attempt, claimGeneration: damaged.claimGeneration, runId: run.runId, output: { schemaHash: HASH_A, value: "Z".repeat(300_000) },
      descriptorVersion: run.descriptorVersion, contractFingerprint: run.contractFingerprint, implFingerprint: HASH_A, provenance: [], writtenAt: NOW });
    expect(checkpoint.state).toBe("inserted");
  }
  fixture.admission.release();
  fixture.machine.release();
  corruptCheckpointOverflow(fixture.path);
}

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

async function interruptJournalRemoval(fixture: BoundFixture, verify: (journal: string) => Promise<void>) {
  const journal = join(fixture.workspace, ".tracker", "control", "journal.json"), unlink = fs.unlinkSync;
  let interrupted = false;
  const fault = vi.spyOn(fs, "unlinkSync").mockImplementation(path => {
    if (String(path) === journal) {
      interrupted = true;
      throw new Error("fixture-interrupt-journal-removal");
    }
    unlink(path);
  });
  syncBuiltinESMExports();
  try {
    await verify(journal);
    expect(interrupted).toBe(true);
    return journal;
  } finally {
    fault.mockRestore();
    syncBuiltinESMExports();
  }
}

function expectParkedAndDeleted(path: string, deleted: string) {
  using restored = new DatabaseSync(path, { readOnly: true });
  const { runId, writeIntentId } = WRITE_INTENT_ATTEMPTING;
  expect({
    intent: restored.prepare("SELECT status FROM write_intents WHERE id=?").get(writeIntentId),
    attempts: restored.prepare("SELECT id FROM write_attempts WHERE intent_id=?").all(writeIntentId),
    run: restored.prepare("SELECT state FROM runs WHERE id=?").get(runId),
    tombstone: restored.prepare("SELECT run_id, cleanup_state FROM deleted_runs WHERE run_id=?").get(deleted),
    deletedRun: restored.prepare("SELECT id FROM runs WHERE id=?").all(deleted),
  }).toEqual({
    intent: { status: "parked" }, attempts: [{ id: WRITE_ATTEMPT.writeAttemptId }], run: { state: "parked-write" },
    tombstone: { run_id: deleted, cleanup_state: "complete" }, deletedRun: [],
  });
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
      const journal = await interruptJournalRemoval(fixture, async journal => {
        await expect(bootAndCountRestores(fixture)).rejects.toThrow();
        expect(existsSync(journal)).toBe(true);
      });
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

async function withRecoveredWriter<T>(fixture: BoundFixture, profileId: string,
  work: (writer: AuthorityDatabase, admission: BoundFixture["admission"]) => Promise<T>,
) {
  const machine = acquireEntrypointAdmission(fixture.workspace, "exclusive", fixture.lifetime);
  try {
    signInBoundProfileFixture(machine);
    const admission = machine.profiles.admitProfile(profileId);
    try {
      const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
      using writer = AuthorityDatabase.open(admission, { ...OPEN, path: fixture.path }, { clock, credentials });
      return await work(writer, admission);
    } finally { admission.release(); }
  } finally { machine.release(); }
}

async function backupParkedStore(fixture: BoundFixture) {
  const earlier = manualClock(clock.now());
  earlier.advanceWall(-1);
  using writer = FixtureAuthorityDatabase.open({ ...OPEN, path: fixture.path }, { clock });
  const deleted = parkAndDelete(fixture, writer);
  expect(writer.runLifecycle.resumeRunDeletionFiles()).toBe(1);
  return { deleted, original: await backup(fixture, writer, earlier) };
}

it("resumes the second checkpointed loss from the recovered backup without replacing the store again", async () => {
  const fixture = await createBoundProfileFixture(), { profileId } = fixture.admission.profileBinding;
  const census = vi.spyOn(inventory, "probeAutomaticRestoreBrowsersClosed").mockResolvedValue(undefined);
  try {
    const store = storeOwner(fixture.admission, profileId);
    const notice = (): unknown => JSON.parse(readFileSync(join(store.control, `automatic-repair-${profileId}.json`), "utf8"));
    const { deleted, original } = await backupParkedStore(fixture);
    fixture.admission.release();
    fixture.machine.release();
    const initial = requireStoreWitness(store);
    removeCheckpointedStore(fixture.path);
    expect(await bootAndCountRestores(fixture)).toBe(1);
    expect(startupStandingForProfile(fixture.lifetime, profileId)?.standing).toBe("open");
    const first = requireStoreWitness(store);
    expect(initial.generation).toBe(original.authorityGeneration);
    expect(first.epoch).not.toBe(initial.epoch);
    expect(first).toMatchObject({ generation: original.authorityGeneration, fences: initial.fences });
    expect(assertReadableStore(store)).toEqual({ current: first, replaced: initial });
    expect(notice()).toMatchObject({ operationId: first.epoch, manifestFileName: original.backupFileName + ".manifest.json" });
    expectParkedAndDeleted(fixture.path, deleted);
    const next = await withRecoveredWriter(fixture, profileId, (writer, admission) =>
      backup({ admission, stateRoot: admission.stateRoot }, writer));
    expect(next.backupFileName).not.toBe(original.backupFileName);
    expect(next.authorityGeneration).toBe(first.generation);
    expect(requireStoreWitness(store)).toEqual(first);
    removeCheckpointedStore(fixture.path);
    const journal = await interruptJournalRemoval(fixture, async pending => {
      await expect(bootAndCountRestores(fixture)).rejects.toThrow();
      expect(readAuthorityRestoreJournal(fixture.workspace)?.restore).toBeDefined();
      expect(existsSync(pending)).toBe(true);
    });
    const second = requireStoreWitness(store), inode = statSync(fixture.path).ino;
    expect(second.epoch).not.toBe(first.epoch);
    expect(second).toMatchObject({ generation: next.authorityGeneration, fences: first.fences });
    expect(assertReadableStore(store)).toEqual({ current: second, replaced: first });
    expect(notice()).toMatchObject({ operationId: second.epoch, manifestFileName: next.backupFileName + ".manifest.json" });
    expect(readAuthorityRestoreJournal(fixture.workspace)?.restore).toMatchObject({
      operationId: second.epoch, profile: { loss: { witness: first } }, unresolvedWriteDigest: first.fences, backupTime: next.createdAt,
    });
    expect(await bootAndCountRestores(fixture)).toBe(0);
    expect(existsSync(journal)).toBe(false);
    expect(statSync(fixture.path).ino).toBe(inode);
    expect(requireStoreWitness(store)).toEqual(second);
    expect(assertReadableStore(store)).toEqual({ current: second, replaced: first });
    expect(startupStandingForProfile(fixture.lifetime, profileId)?.standing).toBe("open");
    expectParkedAndDeleted(fixture.path, deleted);

    const { path } = fixture;
    await withRecoveredWriter(fixture, profileId, async database => {
      expect(requireStoreWitness(store, path)).toEqual(second);
      await assertSettlement(nativeWitnessReads, { database, store, path }, 900, true);
      const cold = requireStoreWitness(store, path);
      expect(cold).toMatchObject({ epoch: second.epoch, generation: second.generation + 1 });
      expect(cold.publication).not.toBe(second.publication);
      expect(assertReadableStore(store)).toEqual({ current: cold });
      await assertSettlement(nativeWitnessReads, { database, store, path }, 902);
    });
    const saved = requireStoreWitness(store, path);
    expect(saved).toMatchObject({ epoch: second.epoch, generation: second.generation + 2, version: 2 });
    expect(await bootAndCountRestores(fixture)).toBe(0);
    expect(statSync(path).ino).toBe(inode);
    expect(requireStoreWitness(store, path)).toEqual(saved);
    expect(assertFullProof(nativeWitnessReads, store, path)).toBe(saved.fences);
    expectParkedAndDeleted(path, deleted);
  } finally {
    census.mockRestore();
    await fixture.close();
  }
});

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
