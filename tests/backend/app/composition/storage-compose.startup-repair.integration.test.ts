import { checkProjectionCleanup, projectionWitness } from "../../../support/fixtures/storage/projection-witness.js";
import { requireStoreWitness } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { witnessDigest } from "../../../../src/backend/storage/sqlite/restore-fence-digest.js";
import { inventoryRowOrder } from "../../../support/fixtures/storage/historical-recent-schema.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs, { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { initializeRegisteredPersonStores, restoreNewestPersonBackup } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { withStoppedMachineStorage } from "../../../../src/backend/app/composition/storage-compose.js";
import { startupStandingForProfile } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { readLocalDebugLog } from "../../../../src/backend/storage/events/local-debug-log.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { acquireInstallation } from "../../../../src/backend/storage/admission/installation.js";
import { offlineMaintenanceWorkspace, OfflineMaintenanceOperationUnavailableError, RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { readAuthorityRestoreJournal } from "../../../../src/backend/storage/admission/installation-recovery.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { OfflineAuthorityRestoreService } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, migrationTableNames, OPENABLE_AUTHORITY_SCHEMA_VERSIONS, SUPPORTED_STOPPED_AUTHORITY_SCHEMA_VERSIONS, UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { manualClock, type TestClock } from "../../../../src/rules/time/clock.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { upgradeStoppedMachineControl } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { prepareUnenrolledPredecessor, createBoundProfileFixture, boundProfileCredentials, withOfflineMaintenanceSync } from "../../../support/helpers/admission-fixture.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { restoreSchema20CompletionFixture } from "../../../support/fixtures/storage/historical-run-schema.js";
import { stoppedLoginStore } from "../../../support/fixtures/storage/stopped-login.js";
const marker10States = ["missing", "damaged", "handoff", "interrupted", "seal", "registry", "witness", "credential", "browser", "missing-backup"] as const;
type Marker10State = typeof marker10States[number];
function makeMarker10StoreUnavailable(state: Marker10State, path: string, paths: ReturnType<typeof stoppedLoginStore>, credentials: string) {
  if (["damaged", "registry"].includes(state)) writeFileSync(path, "synthetic SQLite damage");
  else unlinkSync(path);
  if (state === "seal") writeFileSync(join(paths.machine, "profile-pepper"), Buffer.alloc(32, 42));
  if (state === "registry") writeFileSync(paths.registry, JSON.stringify({ ...paths.prior, revision: paths.prior.revision + 1 }));
  if (state === "credential") writeFileSync(credentials, "incompatible synthetic credential");
}
function assertMarker10Refused({ state, path, journalPath, paths, credentials, browserCalls, before }: {
  state: Marker10State; path: string; journalPath: string; paths: ReturnType<typeof stoppedLoginStore>; credentials: string;
  browserCalls: number | undefined; before: Readonly<{ registry: Buffer; witness: Buffer; credentials: Buffer }>;
}) {
  assert.equal(browserCalls, state === "browser" ? 1 : undefined);
  if (state === "registry") assert.equal(readFileSync(path, "utf8"), "synthetic SQLite damage");
  else assert.equal(existsSync(path), false);
  assert.equal(existsSync(journalPath), false);
  assert.equal(existsSync(paths.intent), false);
  assert.deepEqual(readFileSync(paths.registry), before.registry);
  assert.deepEqual(readFileSync(paths.witness), before.witness);
  assert.deepEqual(readFileSync(credentials), before.credentials);
  assert.deepEqual(JSON.parse(readFileSync(paths.marker, "utf8")), { schemaVersion: 10 });
}
async function interruptMarker10Settlement(start: () => Promise<void>, registry: string, journal: string) {
  const rename = fs.renameSync;
  const interrupt = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to) === registry && existsSync(journal)) throw new Error("fixture restore settlement interruption");
    rename(from, to);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(start); }
  finally {
    interrupt.mockRestore();
    syncBuiltinESMExports();
  }
}
async function exercisePredecessorHandoff({ workspace, lifetime, clock, control, profileId }: {
  workspace: string; lifetime: RuntimeLifetimeLock; clock: TestClock; control: string; profileId: string;
}) {
  const stale = join(control, ".installation-mutation.lock"), journal = join(control, "journal.json");
  const witness = join(control, `stopped-store-${profileId}.pin`), before = readFileSync(witness);
  writeFileSync(stale, JSON.stringify({ nonce: randomUUID() }), { flag: "wx", mode: 0o600 });
  const unlink = fs.unlinkSync;
  let witnessed = false, contention: unknown;
  const observe = vi.spyOn(fs, "unlinkSync").mockImplementation(path => {
    if (String(path) === journal) {
      assert.notDeepEqual(readFileSync(witness), before);
      witnessed = true;
    }
    unlink(path);
  });
  syncBuiltinESMExports();
  try {
    await withStoppedMachineStorage(workspace, lifetime, () => {
      assert.equal(witnessed, true);
      assert.ok(contention instanceof OfflineMaintenanceOperationUnavailableError);
      assert.equal(contention.reason, "offline-maintenance-busy");
      return Promise.resolve();
    }, async (admission, operation) => {
      lifetime.assertOfflineMaintenance(operation, workspace);
      admission.machine.assertOfflineMaintenance(operation);
      assert.equal(existsSync(stale), false);
      await restoreNewestPersonBackup(admission, operation, clock);
      queueMicrotask(() => queueMicrotask(() => {
        try { lifetime.beginOfflineMaintenance(workspace).release(); }
        catch (error) { contention = error; }
      }));
    });
  } finally {
    observe.mockRestore();
    syncBuiltinESMExports();
  }
}

it.each(marker10States)(
  "admits marker-10 startup restore only with verified custody (%s)", async state => {
    const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
    const root = f.machine.stateRoot, control = join(f.workspace, ".tracker", "control");
    const directory = join(f.stateRoot, "backups", "authority"), journalPath = join(control, "journal.json");
    const credentials = join(f.stateRoot, "credentials", "protected.json"), credentialBytes = readFileSync(credentials);
    const db = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "marker-10-startup-restore" },
      { clock, credentials: boundProfileCredentials(f.admission) });
    const restore = vi.spyOn(OfflineAuthorityRestoreService.prototype, "restoreNewest");
    let lifetime: RuntimeLifetimeLock | undefined;
    try {
      try {
        if (state !== "missing-backup") {
          const backup = await new AuthorityBackupService(f.admission, db.backup, { directory }, clock)
            .request({ trigger: "schema-migration", requiredGeneration: db.getMeta().authorityGeneration });
          assert.equal(backup.manifests.length, 1);
        }
      } finally { db.close(); }
      await f.closeController();
      const paths = stoppedLoginStore(root, f.workspace), profileId = paths.prior.profiles[0]?.profileId;
      assert.ok(profileId);
      makeMarker10StoreUnavailable(state, f.path, paths, credentials);
      if (state === "witness") unlinkSync(join(control, `stopped-store-${profileId}.pin`));
      const browser = state === "browser" ? vi.spyOn(profileBrowserClosure, "probeClosed").mockRejectedValue(new Error("fixture browser closure refused")) : undefined;
      const registryBefore = readFileSync(paths.registry), witnessBefore = readFileSync(paths.witness), expectedCredentials = readFileSync(credentials);
      lifetime = await RuntimeLifetimeLock.acquire(0);
      const start = (held: RuntimeLifetimeLock) => initializeRegisteredPersonStores(f.workspace, held, { primaryDisplay: null }, clock);
      if (state === "missing") {
        await assert.rejects(RuntimeAdmission.issue.convertStoppedMachineControl(f.workspace, lifetime, { convertPredecessor: true }));
        assert.equal(restore.mock.calls.length, 0);
        assert.equal(existsSync(journalPath), false);
        assert.equal(existsSync(f.path), false);
      }
      if (state === "interrupted") {
        const initialLifetime = lifetime;
        await interruptMarker10Settlement(() => start(initialLifetime), paths.registry, journalPath);
        assert.equal(restore.mock.calls.length, 1);
        assert.equal(readAuthorityRestoreJournal(f.workspace, "stopped")?.invalidation?.document.schemaVersion, 5);
        assert.ok(existsSync(f.path));
        assert.equal(existsSync(paths.intent), false);
        assert.deepEqual(JSON.parse(readFileSync(paths.marker, "utf8")), { schemaVersion: 10 });
        await lifetime.close();
        lifetime = await RuntimeLifetimeLock.acquire(0);
      } else if (!(["missing", "damaged", "handoff"] as const).some(repaired => repaired === state)) {
        await assert.rejects(start(lifetime));
        assertMarker10Refused({ state, path: f.path, journalPath, paths, credentials, browserCalls: browser?.mock.calls.length,
          before: { registry: registryBefore, witness: witnessBefore, credentials: expectedCredentials } });
        return;
      }
      const rename = fs.renameSync;
      let published = false;
      const publication = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to) === paths.marker) {
          assert.equal(existsSync(journalPath), false);
          assert.equal(readdirSync(directory).filter(name => name.endsWith(".manifest.json")).length, 2);
          published = true;
        }
        rename(from, to);
      });
      syncBuiltinESMExports();
      try {
        if (state === "handoff") await exercisePredecessorHandoff({ workspace: f.workspace, lifetime, clock, control, profileId });
        await start(lifetime);
      }
      finally { publication.mockRestore(); syncBuiltinESMExports(); }
      assert.equal(published, true);
      assert.equal(restore.mock.calls.length, 1);
      assert.equal(existsSync(journalPath), false);
      assert.equal(existsSync(paths.intent), false);
      assert.deepEqual(JSON.parse(readFileSync(paths.marker, "utf8")), { schemaVersion: 11 });
      assert.ok(existsSync(join(control, `automatic-repair-${profileId}.json`)));
      assert.equal(readdirSync(directory).filter(name => name.endsWith(".manifest.json")).length, 2);
      assert.deepEqual(readFileSync(credentials), credentialBytes);
      assertRepairedDatabase(f.path, undefined);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await lifetime?.close();
      await f.close();
    }
  });

it("keeps a machine-control plan terminal and leaves projection repair and stale-lock recovery to fresh startup", async () => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  const { workspace } = f, profileId = f.admission.profileBinding.profileId;
  const stale = join(f.machine.stateRoot, "machine", ".profile-ops.lock");
  const unexpected = () => assert.fail("plan would adopt, open a write-capable inventory, or launch a browser");
  const adoption = { defaultPair: { stateRoot: f.machine.stateRoot, artifactRoot: f.machine.artifactRoot },
    initializeFresh: unexpected, verifyExisting: unexpected };
  let lifetime: RuntimeLifetimeLock | undefined;
  try {
    await f.closeController();
    const database = new DatabaseSync(f.path);
    try { database.exec("DROP TABLE run_search"); } finally { database.close(); }
    const before = readFileSync(f.path);
    const lock = JSON.stringify({ nonce: randomUUID() });
    writeFileSync(stale, lock, { flag: "wx", mode: 0o600 });
    const inspectionLifetime = await RuntimeLifetimeLock.acquire(0);
    lifetime = inspectionLifetime;
    assert.throws(() => {
      Reflect.apply(acquireInstallation, undefined, [workspace, "exclusive", inspectionLifetime, { ...adoption, inspectOnly: true }]);
    }, /profile-control-inspection-requires-dedicated-admission/u);
    assert.throws(() => {
      Reflect.apply(acquireInstallation, undefined, [workspace, "inspection", inspectionLifetime, adoption]);
    }, /profile-control-inspection-requires-stopped-custody/u);
    const machine = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, inspectionLifetime, { inspectOnly: true });
    const operation = machine.machine.maintenanceOperation();
    try {
      assert.throws(() => offlineMaintenanceWorkspace(operation), { reason: "offline-maintenance-unissued" });
      assert.throws(() => machine.profiles.admitStoppedProfileRepair(profileId, operation), /profile-control-inspection-read-only/u);
      const control = machine.machine.beginStoppedMachineControlUpgrade(operation);
      try { assert.throws(() => control.run(false), /profile-control-inspection-read-only/u); } finally { control.release(); }
      const report = await upgradeStoppedMachineControl(machine, { plan: true, hostFacts: { primaryDisplay: null } },
        { clock, composeInventory: unexpected, createProbe: unexpected });
      assert.equal(report.state, "current");
    } finally { machine.release(); }
    assert.throws(() => acquireEntrypointAdmission(workspace, "shared", inspectionLifetime), /profile-control-inspection-lifetime-read-only/u);
    await assert.rejects(initializeRegisteredPersonStores(workspace, inspectionLifetime, { primaryDisplay: null }, clock),
      error => error instanceof Error && error.cause instanceof Error && error.cause.message === "profile-control-inspection-lifetime-read-only");
    await assert.rejects(RuntimeAdmission.issue.convertStoppedMachineControl(workspace, inspectionLifetime, { convertPredecessor: true }),
      /profile-control-inspection-lifetime-read-only/u);
    const send = vi.fn((_message: unknown, _handle: unknown, done: (error: null) => void) => {
      done(null);
      return true;
    });
    const child = Object.assign(new EventEmitter(), { connected: true, exitCode: null, signalCode: null, send }) as unknown as Parameters<RuntimeLifetimeLock["share"]>[0];
    try { assert.throws(() => inspectionLifetime.share(child), /runtime-lifetime-workspace-unproved/u); }
    finally { child.emit("close"); }
    assert.equal(send.mock.calls.length, 0);
    assert.deepEqual(readFileSync(f.path), before);
    assert.equal(readFileSync(stale, "utf8"), lock);
    const { port } = inspectionLifetime;
    await inspectionLifetime.close();
    lifetime = await RuntimeLifetimeLock.acquire(port);
    await initializeRegisteredPersonStores(workspace, lifetime, { primaryDisplay: null }, clock);
    assert.equal(existsSync(stale), false);
    assertRepairedDatabase(f.path, undefined);
  } finally {
    await lifetime?.close();
    await f.close();
  }
});

function openWorkspace(workspace: string, lifetime: RuntimeLifetimeLock, clock: TestClock) {
  const machine = acquireEntrypointAdmission(workspace, "shared", lifetime);
  const runtime = composeProfileRuntime({ admission: machine, clock, hostFacts: { primaryDisplay: null } });
  return { attempt: () => runtime.storage.session.openInstallationPerson({ at: clock.now().toISOString() }), async close() { await runtime.logout.close("shutdown"); machine.release(); } };
}

async function assertHeld({ workspace, lifetime }: { workspace: string; lifetime: RuntimeLifetimeLock }, clock: TestClock, code: string): Promise<void> {
  const session = openWorkspace(workspace, lifetime, clock);
  try { assert.throws(session.attempt, { code }); } finally { await session.close(); }
}

function searchState(path: string): unknown {
  const database = new DatabaseSync(path, { readOnly: true });
  try { return database.prepare("SELECT search_state FROM database_states WHERE id=1").get()?.search_state; } finally { database.close(); }
}

function nonProjectionRows(database: DatabaseSync) {
  return migrationTableNames(CURRENT_AUTHORITY_SCHEMA_VERSION).filter(table => table !== "run_search").map(table => [table,
    database.prepare(`SELECT * FROM ${table} ORDER BY ${inventoryRowOrder(table)}`).all().map(row => {
      if (table === "database_states") { delete row.search_generation; delete row.search_state; }
      return row;
    }),
  ]);
}

const held = {
  "attachment-bytes-changed": "STORAGE_PROFILE_FORMAT_UNSUPPORTED",
  "critical-fence-missing": "STORAGE_PROFILE_FORMAT_UNSUPPORTED",
  "unknown-record-field": "STORAGE_PROFILE_FORMAT_UNSUPPORTED",
  foreign: "STORAGE_AUTOMATIC_REPAIR_REFUSED",
  future: "STORAGE_PROFILE_NEWER_VERSION",
  unsupported: "STORAGE_PROFILE_FORMAT_UNSUPPORTED",
  "unpublished-assistant26": "STORAGE_PROFILE_FORMAT_UNSUPPORTED",
  "unpublished-assistant26-projection-missing": "STORAGE_PROFILE_FORMAT_UNSUPPORTED",
  "recovery-refusal": "STARTUP_CRASH_RECOVERY_REFUSED",
} as const;

function changeAttachmentBytes(native: DatabaseSync, attachmentId: string) {
  const trigger = native.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='assistant_attachments_accept_only'").get();
  assert.ok(trigger && typeof trigger.sql === "string");
  native.exec("DROP TRIGGER assistant_attachments_accept_only");
  try { assert.equal(native.prepare("UPDATE assistant_attachments SET bytes=? WHERE id=?").run(new TextEncoder().encode("Retained bytes"), attachmentId).changes, 1); }
  finally { native.exec(trigger.sql); }
  assert.throws(() => inspectNativeAuthority(native, CURRENT_AUTHORITY_SCHEMA_VERSION, false, true), /assistant-attachment-bytes-invalid/);
}

function damageAuthority(native: DatabaseSync, state: RepairState, attachmentId: string) {
  native.exec("PRAGMA foreign_keys=ON");
  if (state === "foreign") {
    const foreign = randomUUID(), trigger = native.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='database_states_binding_immutable'").get();
    assert.ok(trigger && typeof trigger.sql === "string");
    native.exec("DROP TRIGGER database_states_binding_immutable");
    try { native.prepare("UPDATE database_states SET profile_id=? WHERE id=1").run(foreign); }
    finally { native.exec(trigger.sql); }
  } else if (state === "future" || state === "unsupported") {
    const version = state === "future" ? CURRENT_AUTHORITY_SCHEMA_VERSION + 1 : 7;
    native.exec(`BEGIN EXCLUSIVE; UPDATE database_states SET schema_version=${version} WHERE id=1; PRAGMA user_version=${version}; COMMIT`);
  } else if (state === "unpublished-assistant26" || state === "unpublished-assistant26-projection-missing") {
    native.exec("DROP TABLE workflow_workbook_selections; UPDATE database_states SET schema_version=26; PRAGMA user_version=26");
    if (state === "unpublished-assistant26-projection-missing") native.exec("DROP TABLE run_search");
  } else if (state === "unknown-record-field") {
    assert.equal(native.prepare("UPDATE settings SET payload_json=json_set(payload_json,'$.fieldFromANewerBuild',true) WHERE id='current'").run().changes, 1);
  } else if (state !== "recovery-refusal") {
    native.exec(state === "critical-fence-missing" ? "DROP TABLE write_attempts" : "DROP TABLE run_search");
    if (state === "attachment-bytes-changed") changeAttachmentBytes(native, attachmentId);
    if (state === "projection-missing-attachment") {
      assert.ok(inspectNativeAuthority(native, CURRENT_AUTHORITY_SCHEMA_VERSION, false, true));
      return nonProjectionRows(native);
    }
  }
  return undefined;
}

function assertRepairedDatabase(path: string, retainedRows: ReturnType<typeof nonProjectionRows> | undefined) {
  const readback = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(readback.prepare("PRAGMA quick_check").get()?.quick_check, "ok"); assert.ok(readback.prepare("SELECT name FROM sqlite_master WHERE name='run_search'").get());
    if (retainedRows) assert.deepEqual(nonProjectionRows(readback), retainedRows, "repair retains bytes, metadata, authority generation and every nonprojection column");
  }
  finally { readback.close(); }
}

const repairStates = ["damaged", "projection-missing", "projection-missing-attachment", ...Object.keys(held) as (keyof typeof held)[]] as const;
type RepairState = typeof repairStates[number];

for (const state of repairStates) it(`restores only SQLite-damaged startup authority and holds everything else: ${state}`, async () => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  const profileId = f.admission.profileBinding.profileId, registryPath = join(f.machine.stateRoot, "machine", "profiles.json");
  const registry = f.machine.readProfileRegistry(), protectedPath = join(f.stateRoot, "credentials", "protected.json"), protectedBytes = readFileSync(protectedPath);
  const database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "startup-repair-fixture" }, { clock, credentials: boundProfileCredentials(f.admission) });
  const directory = join(f.stateRoot, "backups", "authority");
  const projectionMissing = state === "projection-missing" || state === "projection-missing-attachment";
  const attachmentId = randomUUID();
  const transport = vi.spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("transport forbidden during startup repair"); });
  const restore = vi.spyOn(OfflineAuthorityRestoreService.prototype, "restoreNewest");
  async function startWithClassification() {
    const classify = state === "damaged" ? vi.spyOn(AuthorityDatabase.stopped, "classifyStartupFailure").mockReturnValueOnce({ kind: "damaged" })
      : state === "projection-missing-attachment" || state === "attachment-bytes-changed" ? vi.spyOn(AuthorityDatabase.stopped, "classifyStartupFailure") : undefined;
    const recovery = state === "recovery-refusal"
      ? vi.spyOn(AuthorityDatabase.stopped, "openStoppedStartupRecovery").mockImplementationOnce(() => { throw new Error("injected-recovery-admission-refusal"); }) : undefined;
    try {
      await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
      if (state === "projection-missing-attachment" || state === "attachment-bytes-changed") {
        const classification: unknown = classify?.mock.results[0]?.value;
        assert.ok(classification && typeof classification === "object" && "kind" in classification);
        assert.equal(classification.kind, state === "projection-missing-attachment" ? "missing-run-search-projection" : "version-skew");
      }
    }
    finally { classify?.mockRestore(); recovery?.mockRestore(); }
  }

  function seedAttachment() {
    const history = database.authority.assistantHistory, conversationId = randomUUID(), messageId = randomUUID(), now = clock.now().toISOString();
    assert.equal(history.apply({ operation: "create", conversationId, title: "Retained attachment" }, now).state, "saved");
    history.stage({ id: attachmentId, conversationId, mediaType: "text/plain", name: "retained.txt", bytes: new TextEncoder().encode("retained bytes"), now });
    const conversation = history.conversation(conversationId, now); assert.ok(conversation);
    database.bindAssistantEpoch(() => 1);
    const accepted = history.accept({ conversationId, expectedRevision: conversation.revision, messageId,
      text: "Read", modelText: "Read", subjectRef: null, attachments: [attachmentId], proposalAnswer: null, now });
    if (accepted.state !== "accepted") assert.fail("turn not accepted");
    assert.equal(typeof history.settle(accepted, { delivery: "answered", usage: { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      reply: { id: randomUUID(), kind: "answer", parts: [{ kind: "text", runs: [{ kind: "plain", text: "Accepted." }] }], modelText: "Accepted." } }, now), "number");
    const attachment = history.attachment(conversationId, attachmentId, now); assert.ok(attachment);
    assert.equal(attachment.messageId, messageId); assert.equal(attachment.ordinal, 1); assert.ok(attachment.expiresAt > now);
    assert.deepEqual(attachment.bytes, new TextEncoder().encode("retained bytes"));
  }

  try {
    if (state === "unknown-record-field") database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    if (state === "projection-missing-attachment" || state === "attachment-bytes-changed") {
      seedAttachment();
    }
    const backup = await new AuthorityBackupService(f.admission, database.backup, { directory }, clock).request({
      trigger: "schema-migration", requiredGeneration: database.getMeta().authorityGeneration });
    const manifest = backup.manifests[0]; assert.ok(manifest);
    database.close();
    const native = new DatabaseSync(f.path);
    let retainedRows: ReturnType<typeof nonProjectionRows> | undefined;
    try { retainedRows = damageAuthority(native, state, attachmentId); }
    finally { native.close(); }
    const startBytes = readFileSync(f.path);
    writeFileSync(join(directory, "invalid-newer.manifest.json"), "invalid manifest", { mode: 0o600 });
    f.admission.release(); f.machine.release(); clock.advanceWall(1000);
    await startWithClassification();
    const after = JSON.parse(readFileSync(registryPath, "utf8")) as { activeProfileId: string | null; sessionGeneration: number };
    if (state === "damaged") {
      assert.equal(restore.mock.calls.length, 1);
      assert.equal(after.activeProfileId, profileId); assert.equal(after.sessionGeneration, registry.sessionGeneration + 1);
      const notice = JSON.parse(readFileSync(join(f.workspace, ".tracker", "control", `automatic-repair-${profileId}.json`), "utf8")) as { profileId: string; backupTime: string };
      assert.equal(notice.profileId, profileId); assert.equal(notice.backupTime, manifest.createdAt);
      assert.equal(readdirSync(join(f.stateRoot, "backups", "suspects")).filter(name => name.endsWith(".sqlite")).length, 1);
    } else {
      assert.equal(restore.mock.calls.length, 0);
      assert.equal(registry.activeProfileId, profileId);
      if (projectionMissing) { assert.equal(after.activeProfileId, profileId); assert.equal(after.sessionGeneration, registry.sessionGeneration); }
      else { assert.equal(after.activeProfileId, null); assert.equal(after.sessionGeneration, registry.sessionGeneration + 1); }
      assert.equal(existsSync(join(f.workspace, ".tracker", "control", `automatic-repair-${profileId}.json`)), false);
      assert.equal(existsSync(join(f.stateRoot, "backups", "suspects")), false);
    }
    assert.equal(existsSync(join(f.workspace, ".tracker", "control", "journal.json")), false);
    if (state === "damaged" || projectionMissing) {
      assertRepairedDatabase(f.path, retainedRows);
      if (projectionMissing) assert.equal(searchState(f.path), "ready");
      await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
      assert.deepEqual(JSON.parse(readFileSync(registryPath, "utf8")), after);
      assert.equal(restore.mock.calls.length, state === "damaged" ? 1 : 0);
    } else {
      if (state !== "recovery-refusal") assert.deepEqual(readFileSync(f.path), startBytes);
      await assertHeld(f, clock, held[state]);
      const boot = readLocalDebugLog(join(f.workspace, rebuildRuntimeIsolation.stateRoot));
      assert.equal(boot.state, "present");
      const areas = boot.records.flatMap(record => record.payload.kind === "debug" ? [record.payload.event.area] : []);
      assert.equal(areas.includes(state === "recovery-refusal" ? "profile-startup-crash-recovery" : "profile-startup-repair"), true);
    }
    assert.deepEqual(readFileSync(protectedPath), protectedBytes); assert.equal(transport.mock.calls.length, 0);
  } finally { transport.mockRestore(); restore.mockRestore(); database.close(); await f.close(); }
});

it("classifies a non-SQLite or malformed person file as damaged and never as version skew", async () => {
  const f = await createBoundProfileFixture();
  const profileId = f.admission.profileBinding.profileId;
  try {
    f.admission.release(); f.machine.release();
    const original = readFileSync(f.path);
    const machine = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, f.lifetime);
    try {
      for (const [value, start, end] of [[0x5a, 0, 100], [0xff, 4096, original.length]] as const) {
        writeFileSync(f.path, Buffer.from(original).fill(value, start, end));
        assert.deepEqual(AuthorityDatabase.stopped.classifyStartupFailure(machine, profileId), { kind: "damaged" });
      }
    } finally { writeFileSync(f.path, original); machine.release(); }
  } finally { await f.close(); }
});

for (const selected of ["held", "none", "healthy"] as const) it(`holds one person's version-skewed database while the other upgrades and ambiguous opening refuses (selected: ${selected})`, async () => {
  const first = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  const firstProfileId = first.admission.profileBinding.profileId;
  createProfileRegistry(first.machine).advanceSession(null);
  first.admission.release(); first.machine.release();
  const second = await createBoundProfileFixture({ workspace: first.workspace, lifetime: first.lifetime, email: "second@ucsd.edu" });
  const registryPath = join(second.machine.stateRoot, "machine", "profiles.json"), secondProfileId = second.admission.profileBinding.profileId;
  try {
    if (selected !== "held") createProfileRegistry(second.machine).advanceSession(selected === "healthy" ? firstProfileId : null);
    await second.closeController();
    const before = JSON.parse(readFileSync(registryPath, "utf8")) as { activeProfileId: string | null; sessionGeneration: number };
    assert.equal(before.activeProfileId, { held: secondProfileId, none: null, healthy: firstProfileId }[selected]);
    const native = new DatabaseSync(second.path);
    try { native.exec("DROP TABLE write_attempts"); } finally { native.close(); }
    const skewed = readFileSync(second.path);
    const restore = vi.spyOn(OfflineAuthorityRestoreService.prototype, "restoreNewest");
    try {
      await initializeRegisteredPersonStores(first.workspace, first.lifetime, { primaryDisplay: null }, clock);
      assert.equal(restore.mock.calls.length, 0);
    } finally { restore.mockRestore(); }
    assert.deepEqual(readFileSync(second.path), skewed);
    const after = JSON.parse(readFileSync(registryPath, "utf8")) as { activeProfileId: string | null; sessionGeneration: number };
    assert.equal(after.activeProfileId, selected === "healthy" ? firstProfileId : null);
    assert.equal(after.sessionGeneration, before.sessionGeneration + (selected === "held" ? 1 : 0));
    assert.equal(startupStandingForProfile(first.lifetime, secondProfileId)?.standing, "held");
    assert.equal(startupStandingForProfile(first.lifetime, firstProfileId)?.standing, "open");
    assert.equal(userVersion(first.path), CURRENT_AUTHORITY_SCHEMA_VERSION);
    const session = openWorkspace(first.workspace, first.lifetime, clock);
    try {
      const result = session.attempt();
      assert.ok(result.state === "refused" && result.code === "PROFILE_MULTIPLE_PEOPLE");
      assert.deepEqual(JSON.parse(readFileSync(registryPath, "utf8")), after);
      assert.deepEqual(readFileSync(second.path), skewed);
    } finally { await session.close(); }
  } finally { await first.close(); }
});

async function schema20Profile() {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  prepareUnenrolledPredecessor(f.machine, f.admission.profileBinding.profileId);
  const native = new DatabaseSync(f.path);
  try { native.exec("BEGIN EXCLUSIVE"); restoreSchema20CompletionFixture(native); native.exec("COMMIT"); } finally { native.close(); }
  return { f, clock };
}
const userVersion = (path: string) => { const raw = new DatabaseSync(path, { readOnly: true }); try { return raw.prepare("PRAGMA user_version").get()?.user_version; } finally { raw.close(); } };

it("starts and signs in to a populated schema-20 profile", async () => {
  const { f, clock } = await schema20Profile(), restore = vi.spyOn(OfflineAuthorityRestoreService.prototype, "restoreNewest");
  try {
    assert.equal(userVersion(f.path), 20);
    f.admission.release(); f.machine.release(); clock.advanceWall(1000);
    await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
    assert.equal(restore.mock.calls.length, 0);
    const session = openWorkspace(f.workspace, f.lifetime, clock);
    try { const result = session.attempt(); assert.equal(result.state, "active", JSON.stringify(result)); } finally { await session.close(); }
    assert.equal(userVersion(f.path), CURRENT_AUTHORITY_SCHEMA_VERSION);
  } finally { restore.mockRestore(); await f.close(); }
});

it("reads the restore-candidate inventory of a schema-20 copy", async () => {
  const { f } = await schema20Profile();
  try {
    const candidate = join(f.stateRoot, "backups", "schema-20-candidate.sqlite");
    mkdirSync(join(f.stateRoot, "backups"), { recursive: true, mode: 0o700 }); copyFileSync(f.path, candidate);
    const sha256 = createHash("sha256").update(readFileSync(candidate)).digest("hex");
    withOfflineMaintenanceSync(f.admission, operation => {
      operation.consume();
      const stopped = f.admission.stopped.forStoppedMaintenance(operation);
      try {
        const copy = stopped.copies.verifiedReadOnlyCopy(candidate, sha256);
        try { assert.ok(AuthorityDatabase.stopped.readRestoreCandidateInventory(stopped, copy, candidate, operation)); } finally { copy.release(); }
      } finally { if (stopped !== f.admission) stopped.release(); }
    });
  } finally { await f.close(); }
});

it("opens at startup and restore exactly the upgradeable stopped versions plus the current one", () => {
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
  assert.deepEqual(UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS, range(8, CURRENT_AUTHORITY_SCHEMA_VERSION - 1));
  assert.deepEqual(OPENABLE_AUTHORITY_SCHEMA_VERSIONS, range(8, CURRENT_AUTHORITY_SCHEMA_VERSION));
  assert.equal(SUPPORTED_STOPPED_AUTHORITY_SCHEMA_VERSIONS.at(-1), CURRENT_AUTHORITY_SCHEMA_VERSION - 1);
});

const projectionSqlite = {
  open: (path: string) => new DatabaseSync(path),
  close: (database: DatabaseSync) => DatabaseSync.prototype.close.call(database),
};
function verifyProjectionRecovery(path: string, lifetime: RuntimeLifetimeLock, proof: ReturnType<typeof projectionWitness>) {
  assert.equal(startupStandingForProfile(lifetime, proof.profileId)?.standing, "open");
  assertRepairedDatabase(path, undefined);
  assert.equal(searchState(path), "ready");
  const current = requireStoreWitness(proof.store, path);
  assert.equal(current.version, 2);
  using database = new DatabaseSync(path, { readOnly: true });
  assert.equal(current.fences, witnessDigest(database, 2));
  assert.equal(witnessDigest(database, proof.prior.version), proof.prior.fences);
}

it.each([
  [1, "matching"], [1, "changed"], [1, "locked"], [1, "pending"], [1, "missing"],
  [2, "matching"], [2, "changed"], [2, "locked"], [2, "pending"], [2, "missing"],
] as const)("checks the v%i witness before missing search repair with %s evidence", async (version, scenario) => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  const restore = vi.spyOn(OfflineAuthorityRestoreService.prototype, "restoreNewest");
  const backup = vi.spyOn(AuthorityBackupService.prototype, "request");
  const start = (lifetime: RuntimeLifetimeLock) => initializeRegisteredPersonStores(f.workspace, lifetime, { primaryDisplay: null }, clock);
  try {
    const proof = projectionWitness(f, version, database => damageAuthority(database, "projection-missing", ""), projectionSqlite);
    f.machine.release();
    proof.disturb(scenario);
    const before = proof.snapshot();
    let tick = 0;
    const now = vi.spyOn(performance, "now");
    if (scenario === "locked") now.mockImplementation(() => ++tick * 10_001);
    try { await start(f.lifetime); }
    finally { now.mockRestore(); }
    if (scenario === "matching") verifyProjectionRecovery(f.path, f.lifetime, proof);
    else {
      const standing = startupStandingForProfile(f.lifetime, proof.profileId);
      assert.ok(standing?.standing === "held");
      assert.equal(standing.code, "STORAGE_STOPPED_STORE_WITNESS_REFUSED");
      assert.equal(restore.mock.calls.length, 0);
      assert.equal(backup.mock.calls.length, 0);
      assert.deepEqual(proof.snapshot(), before);
      await f.closeController();
      proof.recover();
      const lifetime = await RuntimeLifetimeLock.acquire(0);
      try {
        await start(lifetime);
        verifyProjectionRecovery(f.path, lifetime, proof);
      } finally { await lifetime.close(); }
    }
    assert.equal(restore.mock.calls.length, 0);
  } finally {
    backup.mockRestore();
    restore.mockRestore();
    await f.close();
  }
});

it.each(["rollback", "close", "both", "committed", "after-commit"] as const)("retains stopped startup custody on projection cleanup failure %s", async fault => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  try {
    createProfileRegistry(f.machine).advanceSession(null);
    const proof = projectionWitness(f, 2, database => damageAuthority(database, "projection-missing", ""), projectionSqlite);
    f.machine.release();
    const other = await createBoundProfileFixture({ workspace: f.workspace, lifetime: f.lifetime, email: "second@ucsd.edu" });
    await other.closeController();
    await checkProjectionCleanup(f, fault, proof, () => initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock));
    assert.equal(startupStandingForProfile(f.lifetime, proof.profileId), undefined);
  } finally { await f.close(); }
});
