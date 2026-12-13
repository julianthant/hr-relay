import { Session } from "node:inspector/promises";
import assert from "node:assert/strict";
import nativeFs, { constants, copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, renameSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, it, vi } from "vitest";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { withOperationProof } from "../../../../src/backend/storage/configuration/credential-safe-file.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService, verifiedBackupFiles, verifyBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { inspectOpenDatabase, openAuthorityBackupSourceReadOnly } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import { StorageMaintenanceCustodyUnavailableError, type StorageMaintenanceOperation } from "../../../../src/backend/storage/maintenance/custody-availability.js";
import { initializeRegisteredPersonStores, upgradeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { RegisteredPersonUpgradeRefusedError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { composeDashboardApplication } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { createProfileOnboarding, type DuoDraft } from "../../../../src/backend/profiles/profile-onboarding.js";
import { createDuoCredentialStore } from "../../../../src/backend/storage/configuration/duo-credential-store.js";
import { SignUpOperationSchema } from "../../../../src/models/profiles/profile.js";
import { createProfileRegistry, withProfileLock } from "../../../../src/backend/profiles/registry.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { syntheticOnboardingDuo, createBoundProfileFixture, boundProfileCredentials, registerBoundProfile, unregisterBoundProfile } from "../../../support/helpers/admission-fixture.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";

import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { OfflineAuthorityRestoreService } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { AuthorityBackupManifestSchema } from "../../../../src/backend/storage/sqlite/recovery-contracts.js";
import { authoritySourceDatabaseIdentity } from "../../../../src/backend/storage/sqlite/database-identity.js";
import { resumeShutdownBackupRetirement } from "../../../../src/backend/storage/maintenance/clean-shutdown-backups.js";
import { createPrivateDirectory, writePrivateStage } from "../../../../src/backend/storage/private-path.js";
import { restoreSchema19RunSettlementFixture } from "../../../support/fixtures/storage/historical-run-schema.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { initialSettingsFileRecord } from "../../../../src/models/config/settings.js";
import { ConfigSnapshotRecordSchema } from "../../../../src/models/config/snapshot.js";
import { TimelineAppendSchema } from "../../../../src/models/events/timeline.js";
import { runClaim } from "../../../../src/models/run/record.js";
import { deriveWriteAuthorityReason } from "../../../../src/rules/write-safety/write-authority-reason.js";
import { ATOMIC_WRITE_COMMIT, CONFIG_SNAPSHOT, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { seedAtomicWriteOwner } from "../../../support/helpers/timeline-write-fixture.js";
import { fenceWriteFixture } from "../../../support/helpers/write-fence-fixture.js";

const clock = manualClock(new Date("2026-11-04T02:00:00.000Z"));


function assertRefusal(error: unknown, operation: StorageMaintenanceOperation): boolean {
  assert.ok(error instanceof StorageMaintenanceCustodyUnavailableError);
  assert.equal(error.constructor, StorageMaintenanceCustodyUnavailableError);
  assert.equal(error.code, "STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE");
  assert.equal(error.operation, operation);
  return true;
}

function workspaceSnapshot(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const visit = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name), stat = lstatSync(path), key = relative(root, path);
      if (stat.isSymbolicLink()) entries[key] = `symlink:${readlinkSync(path)}`;
      else if (stat.isDirectory()) { entries[key] = "directory"; visit(path); }
      else entries[key] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  visit(root);
  return entries;
}

const payloadObserver: { reads?: ReturnType<typeof spyOnOpenSync>; watchers: number } = { watchers: 0 };

function spyOnOpenSync() {
  const reads = vi.spyOn(nativeFs, "openSync");
  syncBuiltinESMExports();
  return reads;
}

function watchPayloadReads(paths: readonly string[]) {
  const watched = new Set(paths), reads = payloadObserver.reads ??= spyOnOpenSync(), start = reads.mock.calls.length;
  payloadObserver.watchers += 1;
  let open = true;
  return {
    assertUnread() { assert.deepEqual(reads.mock.calls.slice(start).filter(args => watched.has(String(args[0]))), [], "maintenance payload opened before refusal"); },
    close() {
      if (!open) return;
      open = false;
      payloadObserver.watchers -= 1;
      if (payloadObserver.watchers > 0) return;
      payloadObserver.reads = undefined;
      reads.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

function parkUnknown(database: AuthorityDatabase, path: string, stateRoot: string) {
  const resolved = resolveConfigWithProvenance(initialSettingsFileRecord().settings, { primaryDisplay: null }, clock,
    { stateRoot, artifactRoot: join(stateRoot, "artifacts") });
  const snapshot = ConfigSnapshotRecordSchema.parse({ ...CONFIG_SNAPSHOT, config: resolved.config, fingerprint: resolved.fingerprint, provenance: resolved.provenance });
  seedAtomicWriteOwner(database, { ...ATOMIC_WRITE_COMMIT,
    transaction: { ...ATOMIC_WRITE_COMMIT.transaction, configFingerprint: snapshot.fingerprint } }, path, { preferredPoolIndex: 2, snapshot });
  fenceWriteFixture(database, { intent: WRITE_INTENT_ATTEMPTING, attempt: WRITE_ATTEMPT }, path);
  const run = database.authority.runs.get(WRITE_INTENT_ATTEMPTING.runId); assert.ok(run);
  const claim = runClaim(run); assert.ok(claim);
  const now = clock.now().toISOString();
  database.authority.writeIntents.parkAttempt({ writeIntentId: WRITE_INTENT_ATTEMPTING.writeIntentId, generation: 1, expectedVersion: 1,
    code: "unknown", message: "synthetic-unresolved-submit", authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "probe", "synthetic-unresolved-submit"), now });
  assert.equal(database.authority.runs.transition({ runId: run.envelope.runId, expectedVersion: run.version,
    claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration }, lifecycle: { state: "parked-write", writeIntentId: WRITE_INTENT_ATTEMPTING.writeIntentId,
      intentGeneration: 1, parkedAt: now, code: "unknown", message: "synthetic-unresolved-submit" }, now }).state, "applied");
  return { intent: database.authority.writeIntents.get(WRITE_INTENT_ATTEMPTING.writeIntentId), run: database.authority.runs.get(run.envelope.runId) };
}

function copyBackupLog(root: string, backup: string, name: "timeline" | "dashboard") {
  const source = join(root, `${name}.db`), target = `${backup}.${name}.db`;
  assert.equal(lstatSync(`${source}-wal`, { throwIfNoEntry: false })?.size ?? 0, 0);
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  const bytes = readFileSync(target);
  return { byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

async function writeInspectedTestBackup(f: Awaited<ReturnType<typeof openProfile>>, createdAt: string) {
  assert.equal(existsSync(`${f.path}-wal`), false, "close the owned SQLite writer before copying test bytes");
  assert.equal(existsSync(`${f.path}-shm`), false);
  const binding = f.admission.profileBinding, directory = join(f.stateRoot, "backups", "authority");
  createPrivateDirectory(directory, { recursive: true, mode: 0o700 });
  const stagedPath = join(directory, `.native-test-${randomUUID()}.sqlite`);
  copyFileSync(f.path, stagedPath, constants.COPYFILE_EXCL);
  const raw = new DatabaseSync(stagedPath, { readOnly: true });
  let observed: ReturnType<typeof inspectOpenDatabase>;
  try { observed = inspectOpenDatabase(raw); } finally { raw.close(); }
  assert.equal(observed.installationId, binding.installationId); assert.equal(observed.profileId, binding.profileId);
  const backupFileName = `authority-g${observed.authorityGeneration}-${Date.parse(createdAt)}-${randomUUID()}.shutdown.sqlite`, path = join(directory, backupFileName);
  renameSync(stagedPath, path);
  const bytes = readFileSync(path);
  const manifest = AuthorityBackupManifestSchema.parse({ kind: "hrauto-authority-backup", manifestVersion: 4,
    logFiles: { timeline: copyBackupLog(f.stateRoot, path, "timeline"), dashboard: copyBackupLog(f.stateRoot, path, "dashboard") },
    backupFileName, sourceDatabaseIdentity: authoritySourceDatabaseIdentity({ kind: "profile", binding }),
    applicationId: observed.applicationId, schemaVersion: observed.schemaVersion, ...binding,
    pageCount: observed.pageCount, authorityGeneration: observed.authorityGeneration,
    authorityContentFingerprint: observed.authorityContentFingerprint, createdAt, byteSize: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    verification: { state: "verified", observedFrom: "backup-copy", observedAt: createdAt,
      applicationId: observed.applicationId, schemaVersion: observed.schemaVersion, ...binding,
      pageCount: observed.pageCount, authorityGeneration: observed.authorityGeneration,
      authorityContentFingerprint: observed.authorityContentFingerprint, quickCheck: observed.quickCheck,
      foreignKeyViolations: observed.foreignKeyViolations, invariantViolations: observed.invariantViolations, exactTableRegistry: observed.exactTableRegistry } });
  const manifestPath = `${path}.manifest.json`;
  writePrivateStage(manifestPath, Buffer.from(JSON.stringify(manifest)));
  const verified = await verifyBackupManifestAtPath(f.admission, manifestPath);
  assert.deepEqual(verified.manifest, manifest); assert.equal(verified.backupPath, path);
  return { path, manifestPath, files: verifiedBackupFiles(verified) };
}

let seed: Awaited<ReturnType<typeof createBoundProfileFixture>>;
let seedProfileId: string;
let template: string;

async function openProfile(held?: RuntimeLifetimeLock) {
  const { workspace, stateRoot, path } = seed;
  createPrivateDirectory(workspace, { mode: 0o700 });
  await using files = new AsyncDisposableStack();
  files.defer(() => nativeFs.rmSync(workspace, { recursive: true }));
  await using setup = new AsyncDisposableStack();
  nativeFs.cpSync(template, workspace, { recursive: true });
  const lifetime = held ?? await RuntimeLifetimeLock.acquire(0);
  if (!held) setup.defer(() => lifetime.close());
  const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  setup.defer(() => machine.release());
  const admission = machine.profiles.admitProfile(seedProfileId);
  setup.defer(() => admission.release());
  registerBoundProfile(admission, machine);
  setup.defer(() => unregisterBoundProfile(admission));
  const controller = files.use(setup.move());
  const cleanup = files.move();
  return { workspace, stateRoot, path, lifetime, machine, admission,
    closeController: () => controller.disposeAsync(),
    close: () => cleanup.disposeAsync(),
  };
}

async function finishSeed({ machine, admission }: typeof seed) {
  const start = performance.now();
  const [operation] = machine.machine.readProfileOperations();
  assert.ok(operation?.kind === "sign-up" && operation.onboarding);
  const { operationId, profileId, onboarding } = operation;
  assert.equal(profileId, admission.profileBinding.profileId);
  assert.equal(operation.phase, "applying");
  assert.equal(onboarding.abort, undefined);
  assert.equal(onboarding.finish, undefined);
  assert.deepEqual(onboarding.attempts, []);
  let draft: DuoDraft = { operationId, profileId, accountId: onboarding.accountId, generation: onboarding.generation,
    attempts: onboarding.attempts, sealed: false, aborted: false, settle: "confirm" };
  const store = createDuoCredentialStore(admission, clock);
  const owner = createProfileOnboarding({
    clock, provider: syntheticOnboardingDuo(), store: () => store,
    read: () => draft,
    update: (_id, change) => {
      const next = change(draft);
      draft = { ...draft, attempts: next.attempts };
      return next.result;
    },
    publicState: () => assert.fail("unexpected browser state request"),
    failureDiagnostic: error => { throw error; },
    onFailure: () => assert.fail("fixture enrollment failed"),
    onEvent: () => assert.fail("unexpected browser event"),
  });
  try {
    await owner.start(operationId, "key");
    const [attempt] = draft.attempts;
    assert.ok(attempt);
    owner.confirm(operationId, "key", attempt.attemptId);
  } finally { await owner.close(); }
  owner.assertClosed();
  owner.verifyProved(draft);
  process.stderr.write(`[custody HookTimeoutError diagnosis] credential fixture ${Math.round(performance.now() - start)}ms\n`);
  const finished = SignUpOperationSchema.parse({ ...operation, phase: "publishing", onboarding: {
    ...onboarding, attempts: draft.attempts, finish: { finishId: randomUUID(), finishedAt: clock.now().toISOString() },
  } });
  return withProfileLock(machine.stateRoot, () => {
    const registry = createProfileRegistry(machine);
    machine.machine.publishProfileOperation(finished);
    const publication = machine.profiles.admitProfilePublication(operationId);
    try { registry.publishSignUp(finished, publication); }
    finally { publication.release(); }
    machine.machine.publishProfileOperation(operationId);
    registry.advanceSession(profileId, "profile-activated");
    return profileId;
  });
}

async function measureSetup<T>(phase: string, run: () => Promise<T>) {
  const profiler = new Session();
  profiler.connect();
  try {
    await profiler.post("Profiler.enable");
    await profiler.post("Profiler.setSamplingInterval", { interval: 5000 });
    await profiler.post("Profiler.start");
    const start = performance.now();
    const result = await run();
    const elapsed = Math.round(performance.now() - start);
    const { profile } = await profiler.post("Profiler.stop");
    const hits = new Map<string, number>();
    for (const node of profile.nodes) {
      const name = node.callFrame.functionName;
      hits.set(name, (hits.get(name) ?? 0) + (node.hitCount ?? 0));
    }
    const top = [...hits].sort((a, b) => b[1] - a[1]).slice(0, 10);
    process.stderr.write(`[custody HookTimeoutError diagnosis] ${phase} ${elapsed}ms samples=${JSON.stringify(top)}\n`);
    return result;
  } finally { profiler.disconnect(); }
}

describe.skipIf(process.platform !== "win32")("actual Windows maintenance refusal", () => {
  beforeAll(async () => {
    seed = await measureSetup("profile-signup", () => createBoundProfileFixture({ pending: "onboarding" }));
  });

  beforeAll(async () => {
    seedProfileId = await measureSetup("enroll-and-publish", () => withOperationProof(() => finishSeed(seed)));
    const registry = seed.machine.readProfileRegistry();
    assert.equal(registry.activeProfileId, seedProfileId);
    const row = registry.profiles.find(profile => profile.profileId === seedProfileId);
    assert.equal(row?.lifecycle, "ready");
    assert.equal(row?.credentialState, "saved");
    assert.equal(row?.duoState, "ready");
    assert.ok(row?.registration.onboardingCompletion);
    assert.deepEqual(seed.machine.machine.readProfileOperations(), []);
    await measureSetup("close", () => seed.closeController());
    const destination = `${seed.workspace}.ready`;
    renameSync(seed.workspace, destination);
    template = destination;
  });

  afterAll(async () => {
    await seed?.close();
    if (template) nativeFs.rmSync(template, { recursive: true, force: true });
  });

  it("refuses service and direct backup capture while preserving source and credentials", async () => {
    const f = await openProfile();
    const database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "native-refusal" }, clock,
      undefined, undefined, undefined, boundProfileCredentials(f.admission));
    const credential = join(f.stateRoot, "credentials", "protected.json");
    const source = readFileSync(f.path), protectedBytes = readFileSync(credential), target = join(f.stateRoot, "refused-backup.sqlite");
    try {
      const service = new AuthorityBackupService(f.admission, database.backup, { directory: join(f.stateRoot, "backups", "authority") }, clock);
      assert.throws(() => service.request({ trigger: "schema-migration", requiredGeneration: database.getMeta().authorityGeneration }), StorageMaintenanceCustodyUnavailableError);
      assert.throws(() => openAuthorityBackupSourceReadOnly(f.admission, f.path), StorageMaintenanceCustodyUnavailableError);
      await assert.rejects(database.backup.onlineBackupTo(target), StorageMaintenanceCustodyUnavailableError);
      assert.equal(existsSync(target), false);
      assert.equal(existsSync(join(f.stateRoot, "backups", "authority")), false);
      assert.deepEqual(readFileSync(f.path), source); assert.deepEqual(readFileSync(credential), protectedBytes);
    } finally { database.close(); await f.close(); }
  });

  it("refuses ready-account deletion while preserving registry and credential files", async () => {
    const f = await openProfile(), profileId = f.admission.profileBinding.profileId;
    const epoch = createProfileRegistry(f.machine).advanceSession(null);
    f.admission.release();
    const registry = f.machine.readProfileRegistry(), key = join(f.machine.stateRoot, "machine", "credential-keys", `${profileId}.json`);
    const keyBytes = readFileSync(key), source = readFileSync(f.path);
    try {
      assert.throws(() => f.machine.machine.deleteProfileAccount(profileId, epoch), StorageMaintenanceCustodyUnavailableError);
      assert.deepEqual(f.machine.readProfileRegistry(), registry);
      assert.deepEqual(readFileSync(key), keyBytes); assert.deepEqual(readFileSync(f.path), source);
    } finally { await f.close(); }
  });

  it("boots current profiles and closes runtime before reporting the unavailable shutdown backup", async () => {
    const f = await openProfile(), port = f.lifetime.port;
    f.admission.release(); f.machine.release();
    try {
      await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
      const machine = acquireEntrypointAdmission(f.workspace, "exclusive", f.lifetime);
      const application = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: machine,
        isolation: rebuildRuntimeIsolation, repoRoot: process.cwd(), backendPortOverride: 0, frontendPortOverride: 0,
        env: {}, clock, preflightRunnerFactory: healthyRuntimePreflightRunners });
      await assert.rejects(application.stop(), StorageMaintenanceCustodyUnavailableError);
      assert.throws(() => machine.assertLive());
      await assert.rejects(fetch(`http://127.0.0.1:${application.port}/api/v1/profile`));
      await f.lifetime.close();
      const restarted = await RuntimeLifetimeLock.acquire(port);
      try { restarted.assertHeld(); } finally { await restarted.close(); }
      assert.equal(existsSync(join(f.stateRoot, "backups", "authority")), false);
    } finally { await f.close(); }
  });
  it("refuses a readable public restore before payload capture and preserves UNKNOWN evidence", async () => {
    const f = await openProfile();
    const database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "native-readable-restore" }, clock,
      undefined, undefined, undefined, boundProfileCredentials(f.admission));
    let operation: ReturnType<typeof f.admission.machine.acquireOfflineMaintenance> | undefined;
    let reads: ReturnType<typeof watchPayloadReads> | undefined;
    try {
      const unknown = parkUnknown(database, f.path, f.stateRoot);
      database.close();
      const candidate = await writeInspectedTestBackup(f, clock.now().toISOString());
      const restore = new OfflineAuthorityRestoreService(profileBrowserClosure, f.admission, {
        authorityPath: f.path, suspectDirectory: join(f.stateRoot, "backups", "suspects"), busyTimeoutMs: 250,
        processLockRoot: join(f.workspace, rebuildRuntimeIsolation.processLockRoot),
      }, async () => { assert.fail("Windows refusal must precede projection rebuild"); }, clock, undefined, boundProfileCredentials(f.admission));
      operation = f.admission.machine.acquireOfflineMaintenance();
      const before = workspaceSnapshot(f.workspace);
      reads = watchPayloadReads([...candidate.files, candidate.manifestPath, join(f.stateRoot, "credentials", "protected.json"),
        join(f.machine.stateRoot, "machine", "credential-keys", `${f.admission.profileBinding.profileId}.json`)]);
      await assert.rejects(restore.restore({ manifestPath: candidate.manifestPath }, operation), error => assertRefusal(error, "restore"));
      reads.assertUnread(); reads.close(); reads = undefined;
      assert.deepEqual(workspaceSnapshot(f.workspace), before);
      assert.equal(existsSync(join(f.stateRoot, "backups", "suspects")), false);
      assert.throws(() => operation?.assertAvailable());
      f.admission.assertLive(); f.lifetime.assertHeld();
      const reopened = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "native-unknown-readback" }, clock,
        undefined, undefined, undefined, boundProfileCredentials(f.admission));
      try {
        assert.deepEqual(reopened.authority.writeIntents.get(WRITE_INTENT_ATTEMPTING.writeIntentId), unknown.intent);
        assert.deepEqual(reopened.authority.runs.get(WRITE_INTENT_ATTEMPTING.runId), unknown.run);
      } finally { reopened.close(); }
    } finally { reads?.close(); database.close(); operation?.release(); await f.close(); }
  });

  it("preserves a valid pending backup retirement before reading or unlinking retained payload", async () => {
    const f = await openProfile();
    const database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "native-pending-retirement" }, clock,
      undefined, undefined, undefined, boundProfileCredentials(f.admission));
    let reads: ReturnType<typeof watchPayloadReads> | undefined;
    try {
      parkUnknown(database, f.path, f.stateRoot);
      database.close();
      const backups = [];
      for (let index = 0; index < 4; index++) backups.push(await writeInspectedTestBackup(f, new Date(clock.nowMs() - (4 - index) * 1000).toISOString()));
      const oldest = backups[0]; assert.ok(oldest);
      const marker = `${oldest.manifestPath}.retiring`;
      renameSync(oldest.manifestPath, marker);
      const before = workspaceSnapshot(f.workspace);
      reads = watchPayloadReads([marker, ...backups.flatMap(backup => [...backup.files, backup.manifestPath])]);
      await assert.rejects(resumeShutdownBackupRetirement(f.admission, clock), error => assertRefusal(error, "backup-retirement"));
      reads.assertUnread(); reads.close(); reads = undefined;
      assert.deepEqual(workspaceSnapshot(f.workspace), before);
      assert.equal(existsSync(marker), true); assert.equal(existsSync(oldest.path), true);
      f.admission.assertLive(); f.lifetime.assertHeld();
    } finally { reads?.close(); database.close(); await f.close(); }
  });

  it("refuses a valid schema 19 startup upgrade before credential capture or backup publication", async () => {
    const lifetime = await RuntimeLifetimeLock.acquire(0), f = await openProfile(lifetime);
    const binding = f.admission.profileBinding, key = join(f.machine.stateRoot, "machine", "credential-keys", `${binding.profileId}.json`);
    let reads: ReturnType<typeof watchPayloadReads> | undefined;
    try {
      await f.closeController();
      assert.throws(() => f.admission.assertLive()); lifetime.assertHeld();
      const raw = new DatabaseSync(f.path);
      try {
        raw.exec("BEGIN EXCLUSIVE"); restoreSchema19RunSettlementFixture(raw); raw.exec("COMMIT");
        const observed = inspectOpenDatabase(raw, 19);
        assert.equal(observed.schemaVersion, 19); assert.equal(observed.installationId, binding.installationId); assert.equal(observed.profileId, binding.profileId);
      } finally { raw.close(); }
      const before = workspaceSnapshot(f.workspace);
      const bootLog = join(f.workspace, rebuildRuntimeIsolation.stateRoot, "logs", "boot.jsonl");
      const previous = readFileSync(bootLog);
      reads = watchPayloadReads([key, join(f.stateRoot, "credentials", "protected.json")]);
      await assert.rejects(upgradeRegisteredPersonStores(f.workspace, lifetime, { primaryDisplay: null }, clock), error => {
        assert.ok(error instanceof RegisteredPersonUpgradeRefusedError);
        return assertRefusal(error.cause, "schema-upgrade");
      });
      reads.assertUnread(); reads.close(); reads = undefined;
      const current = readFileSync(bootLog);
      assert.deepEqual(current.subarray(0, previous.length), previous);
      const { payload } = TimelineAppendSchema.parse(JSON.parse(current.toString("utf8", previous.length)));
      assert.equal(payload.kind, "debug");
      const { category, phase, area, reason } = payload.event;
      assert.deepEqual({ category, phase, area, reason }, { category: "boot", phase: "started", area: "profile-startup-upgrade", reason: "admission" });
      assert.deepEqual(workspaceSnapshot(f.workspace), { ...before, [relative(f.workspace, bootLog)]: createHash("sha256").update(current).digest("hex") });
      assert.equal(existsSync(join(f.stateRoot, "backups", "authority")), false);
      const machine = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, lifetime);
      try { machine.assertLive(); } finally { machine.release(); }
      lifetime.assertHeld();
    } finally { reads?.close(); await f.close(); await lifetime.close(); }
  });

  it("refuses a held profile layout migration before profile or credential capture", async () => {
    const f = await openProfile(), profileId = f.admission.profileBinding.profileId;
    const operation = f.machine.machine.acquireOfflineMaintenance(); operation.consume();
    let reads: ReturnType<typeof watchPayloadReads> | undefined;
    try {
      const before = workspaceSnapshot(f.workspace);
      reads = watchPayloadReads([f.path, join(f.stateRoot, "credentials", "protected.json"),
        join(f.machine.stateRoot, "machine", "credential-keys", `${profileId}.json`)]);
      await assert.rejects(f.machine.upgrade.forStoppedProfileLayout(profileBrowserClosure, profileId, operation, clock, { primaryDisplay: null }),
        error => assertRefusal(error, "layout-migration"));
      reads.assertUnread(); reads.close(); reads = undefined;
      assert.deepEqual(workspaceSnapshot(f.workspace), before);
      operation.assertHeld(); assert.throws(() => operation.assertAvailable()); f.machine.assertLive(); f.lifetime.assertHeld();
    } finally { reads?.close(); operation.release(); await f.close(); }
  });

});
