import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { readLocalDebugLog } from "../../../../src/backend/storage/events/local-debug-log.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import type { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { OfflineAuthorityRestoreService } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, migrationTableNames, OPENABLE_AUTHORITY_SCHEMA_VERSIONS, SUPPORTED_STOPPED_AUTHORITY_SCHEMA_VERSIONS, UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { manualClock, type TestClock } from "../../../../src/rules/time/clock.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { prepareUnenrolledPredecessor, createBoundProfileFixture, boundProfileCredentials, withOfflineMaintenanceSync } from "../../../support/helpers/admission-fixture.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { restoreSchema20CompletionFixture } from "../../../support/fixtures/storage/historical-run-schema.js";

const fields = (email: string, clock: TestClock) => ({ email, password: "disposable-fixture-password", at: clock.now().toISOString() });

function signIn(workspace: string, lifetime: RuntimeLifetimeLock, clock: TestClock, email: string) {
  const machine = acquireEntrypointAdmission(workspace, "shared", lifetime);
  const runtime = composeProfileRuntime({ admission: machine, clock, hostFacts: { primaryDisplay: null } });
  return { attempt: () => runtime.storage.session.signIn(fields(email, clock)), async close() { await runtime.logout.close("shutdown"); machine.release(); } };
}

async function assertHeld({ workspace, lifetime }: { workspace: string; lifetime: RuntimeLifetimeLock }, clock: TestClock, email: string, code: string): Promise<void> {
  const session = signIn(workspace, lifetime, clock, email);
  try { assert.throws(session.attempt, { code }); } finally { await session.close(); }
}

function searchState(path: string): unknown {
  const database = new DatabaseSync(path, { readOnly: true });
  try { return database.prepare("SELECT search_state FROM database_states WHERE id=1").get()?.search_state; } finally { database.close(); }
}

function nonProjectionRows(database: DatabaseSync) {
  return migrationTableNames(CURRENT_AUTHORITY_SCHEMA_VERSION).filter(table => table !== "run_search").map(table => [table,
    database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => {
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
  const database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "startup-repair-fixture" }, clock,
    undefined, undefined, undefined, boundProfileCredentials(f.admission));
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
      await assertHeld(f, clock, "fixture@ucsd.edu", held[state]);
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
      for (const damage of ["not-a-database", "malformed-pages"] as const) {
        const bytes = Buffer.from(original);
        if (damage === "not-a-database") bytes.fill(0x5a, 0, 100);
        else bytes.fill(0xff, 4096);
        writeFileSync(f.path, bytes);
        assert.deepEqual(AuthorityDatabase.stopped.classifyStartupFailure(machine, profileId), { kind: "damaged" });
      }
    } finally { writeFileSync(f.path, original); machine.release(); }
  } finally { await f.close(); }
});

for (const selected of ["held", "none", "healthy"] as const) it(`holds one person's version-skewed database while the other person upgrades, recovers and signs in (selected: ${selected})`, async () => {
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
    if (selected === "healthy") {
      const other = signIn(first.workspace, first.lifetime, clock, "second@ucsd.edu");
      try { const result = other.attempt(); assert.ok(result.state === "refused" && result.code === "PROFILE_TRANSITION_BLOCKED", JSON.stringify(result)); }
      finally { await other.close(); }
      assert.deepEqual(JSON.parse(readFileSync(registryPath, "utf8")), after);
    } else await assertHeld(first, clock, "second@ucsd.edu", "STORAGE_PROFILE_FORMAT_UNSUPPORTED");
    const session = signIn(first.workspace, first.lifetime, clock, "fixture@ucsd.edu");
    try { const result = session.attempt(); assert.equal(result.state, "active", JSON.stringify(result)); } finally { await session.close(); }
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
    const session = signIn(f.workspace, f.lifetime, clock, "fixture@ucsd.edu");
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
