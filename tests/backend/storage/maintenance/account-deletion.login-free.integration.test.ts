import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import nativeFs, { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { it, onTestFinished, vi } from "vitest";
import { createProfileSessionPorts } from "../../../../src/backend/profiles/profile-session.js";
import { assertLogoutResourcesClosed, logoutBlockingWrites } from "../../../../src/backend/storage/maintenance/profile-custody.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { runRecordColumns } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { LogoutOperationSchema } from "../../../../src/models/profiles/profile.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { WriteAttemptRecordSchema, WriteIntentRecordSchema } from "../../../../src/rules/write-safety/write-safety.js";
import { ABSENCE_1, ABSENCE_2, CONFIG_SNAPSHOT, LATEST, UUID_6, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { AccountDeletionSchema } from "../../../../src/backend/storage/maintenance/account-deletion.js";
import { fixedLayoutEntries } from "../../../../src/backend/storage/maintenance/fixed-layout.js";
import { FakeKeyringEntry } from "../../../support/helpers/credential-keychain-fake.js";
import { accountDeletionInstallation, insertUnresolvedWrite, interruptDirectorySync, syntheticProcessCensus } from "../../../support/helpers/backend/account-deletion-installation.js";

async function loginFreeInstallation() {
  const f = await accountDeletionInstallation();
  onTestFinished(() => f.close());
  syntheticProcessCensus();
  const setup = () => f.runtime.storage.session.openInstallationPerson({ createWorkspace: true, at: systemClock.now().toISOString() });
  const active = setup();
  assert.equal(active.state, "active");
  assert.equal(f.machine.readProfileRegistry().profiles[0]?.registration.workspace, true);
  const backup = await f.retainBackup(active);
  const operation = await f.logOut(active);
  const journal = join(f.workspace, ".tracker", "control", "account-deletion.json");
  const root = join(f.machine.stateRoot, "profiles", active.profileId);
  const key = `Relay:${f.machine.locator.installationId}:${active.profileId}`;
  const hasKey = () => FakeKeyringEntry.snapshot().some(([account]) => account === key);
  assert.equal(hasKey(), true);
  return { f, setup, active, operation, backup, journal, root, hasKey };
}

it("erases a login-free workspace and opens a fresh workspace", async () => {
  const { f, setup, active, operation, backup, journal, root, hasKey } = await loginFreeInstallation();
  assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount("foreign"), { code: "PROFILE_SESSION_STALE" });
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(backup), true);
  f.runtime.storage.settlement.deleteLoggedOutAccount(operation);
  assert.equal(hasKey(), false);
  assert.equal(existsSync(root), false);
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(backup), false);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
  const next = setup();
  assert.equal(next.state, "active");
  assert.notEqual(next.profileId, active.profileId);
});

it("resumes login-free erasure after interruption with a verified backup", async () => {
  const { f, operation, backup, journal, root, hasKey } = await loginFreeInstallation();
  const unlink = nativeFs.unlinkSync;
  const stop = vi.spyOn(nativeFs, "unlinkSync").mockImplementation(path => {
    if (String(path) === backup) throw new Error("synthetic erasure interruption");
    unlink(path);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(operation), { code: "PROFILE_ACCOUNT_DELETION_REFUSED" }); }
  finally {
    stop.mockRestore();
    syncBuiltinESMExports();
  }
  assert.equal(hasKey(), false);
  assert.equal(existsSync(backup), true);
  const plan = AccountDeletionSchema.parse(JSON.parse(readFileSync(journal, "utf8")));
  assert.equal(plan.pending, true);
  assert.equal("priorVerifiers" in plan, false);
  assert.equal("verifiers" in plan, false);
  await f.restart();
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(root), false);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
});

it.each(["root", "head", "registry"] as const)("syncs the already applied %s erase step before advancing recovery", async boundary => {
  const { f, active, operation, journal, root, hasKey } = await loginFreeInstallation();
  const machine = join(f.machine.stateRoot, "machine");
  const entry = { root, head: join(machine, "credential-keys", `${active.profileId}.json`), registry: join(machine, "profiles.json") }[boundary];
  const before = boundary === "registry" ? readFileSync(entry) : undefined;
  const effectVisible = () => before === undefined ? !existsSync(entry) : !readFileSync(entry).equals(before);
  const failure = new Error("synthetic directory sync interruption");
  const restore = interruptDirectorySync(dirname(entry), effectVisible, failure);
  try {
    assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(operation),
      error => error instanceof Error && error.cause instanceof Error && error.cause.cause === failure);
  } finally { restore(); }
  assert.equal(effectVisible(), true);
  assert.equal(hasKey(), false);
  const captured = readFileSync(journal);
  const witnessPath = join(dirname(journal), "profile-registry.json");
  const witness = readFileSync(witnessPath);
  const plan = AccountDeletionSchema.parse(JSON.parse(captured.toString("utf8")));
  assert.equal(plan.pending, boundary !== "registry");
  assert.equal(plan.credentialCursor, { root: 0, head: 1, registry: 2 }[boundary]);
  const restoreReplay = interruptDirectorySync(dirname(entry), effectVisible, failure);
  try {
    await assert.rejects(f.restart(), error => error instanceof Error && error.cause === failure);
  } finally { restoreReplay(); }
  assert.deepEqual(readFileSync(journal), captured);
  assert.deepEqual(readFileSync(witnessPath), witness);
  await f.restart();
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(root), false);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
});

it.each(["operation", "head-value"] as const)("refuses changed %s evidence before current-format recovery removes the key", async change => {
  const { f, active, operation, journal, root, backup, hasKey } = await loginFreeInstallation();
  const machine = join(f.machine.stateRoot, "machine");
  const head = join(machine, "credential-keys", `${active.profileId}.json`);
  const pending = join(machine, "credential-operations", `${active.profileId}.json`);
  const failure = new Error("synthetic journal publication interruption");
  const restore = interruptDirectorySync(dirname(journal), () => existsSync(journal), failure);
  try {
    assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(operation), error => error instanceof Error && error.cause === failure);
  } finally { restore(); }
  assert.equal(hasKey(), true);
  const plan = AccountDeletionSchema.parse(JSON.parse(readFileSync(journal, "utf8")));
  assert.deepEqual([plan.cursor, plan.credentialCursor, plan.pending], [0, 0, false]);
  if (change === "operation") {
    mkdirSync(dirname(pending), { recursive: true, mode: 0o700 });
    writeFileSync(pending, "{}", { mode: 0o600, flag: "wx" });
  } else {
    const changed = AccountDeletionSchema.parse({ ...plan, head: { ...plan.head, key: { ...plan.head.key, keyId: plan.operationId } } });
    assert.notEqual(changed.head.key.keyId, plan.head.key.keyId);
    writeFileSync(journal, JSON.stringify(changed));
  }
  const captured = readFileSync(journal);
  const profile = fixedLayoutEntries(root);
  const headBytes = readFileSync(head);
  const registry = readFileSync(join(machine, "profiles.json"));
  await assert.rejects(f.restart(),
    error => error instanceof Error && error.cause instanceof Error && error.cause.message === "account-deletion-credentials-changed");
  assert.equal(hasKey(), true);
  assert.equal(existsSync(backup), true);
  assert.deepEqual(fixedLayoutEntries(root), profile);
  assert.deepEqual(readFileSync(head), headBytes);
  assert.deepEqual(readFileSync(join(machine, "profiles.json")), registry);
  assert.deepEqual(readFileSync(journal), captured);
  if (change === "operation") assert.equal(readFileSync(pending, "utf8"), "{}");
});

it("preserves the login-free profile and backup while a write is unresolved", async () => {
  const { f, operation, root, backup, journal, hasKey } = await loginFreeInstallation();
  const database = new DatabaseSync(join(root, "state.db"));
  try { insertUnresolvedWrite(database); }
  finally { database.close(); }
  assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(operation),
    error => error instanceof Error && error.cause instanceof Error && error.cause.message === "account-deletion-unresolved-write");
  assert.equal(hasKey(), true);
  assert.equal(existsSync(backup), true);
  assert.equal(existsSync(journal), false);
});

const saveCases = ["missing proof", "another attempt", "unfinished run", "proved absence"] as const;
type SaveCase = typeof saveCases[number];

function seedRetryableSave(path: string, condition: SaveCase) {
  using database = new DatabaseSync(path);
  const snapshot = database.prepare("SELECT id, fingerprint FROM settings_snapshots LIMIT 1").get();
  assert.ok(snapshot);
  const { writeIntentId, generation } = WRITE_INTENT_ATTEMPTING;
  const settlement = { state: "safe-to-retry", writeIntentId, generation, decidedAt: LATEST, evidence: [ABSENCE_1, ABSENCE_2] };
  const intent = WriteIntentRecordSchema.parse({ ...WRITE_INTENT_ATTEMPTING, status: "retryable", settlement,
    resolvedAt: LATEST, updatedAt: LATEST, version: 2 });
  assert.ok(intent.status === "retryable");
  const run = RunRecordSchema.parse({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope, workflow: intent.workflowId,
    runId: intent.runId, itemId: intent.itemId, attempt: intent.runAttempt, configSnapshotId: snapshot.id, configFingerprint: snapshot.fingerprint },
    lifecycle: condition === "unfinished run" ? QUEUED_RUN.lifecycle : { state: "terminal", outcome: "interrupted", endedAt: LATEST } });
  const row = runRecordColumns(run), keys = Object.keys(row);
  database.prepare(`INSERT INTO runs (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...Object.values(row));
  database.exec("UPDATE database_states SET authority_generation=authority_generation+1, search_generation=NULL, search_state='invalid' WHERE id=1");
  database.prepare("INSERT INTO write_intents(id,system,idempotency_key,idempotency_key_digest,status,generation,run_id,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(writeIntentId, intent.system, intent.idempotencyKey, intent.idempotencyKeyDigest, intent.status, generation,
      intent.runId, JSON.stringify(intent), intent.createdAt, intent.updatedAt);
  if (condition === "missing proof") return;
  const attempt = WriteAttemptRecordSchema.parse({ ...WRITE_ATTEMPT, recordedAt: LATEST,
    writeAttemptId: condition === "another attempt" ? UUID_6 : intent.currentAttemptId, outcome: { state: "safe-to-retry", settlement } });
  database.prepare("INSERT INTO write_attempts(id,intent_id,generation,run_id,payload_json,created_at) VALUES(?,?,?,?,?,?)")
    .run(attempt.writeAttemptId, writeIntentId, generation, intent.runId, JSON.stringify(attempt), attempt.recordedAt);
}

it.each(saveCases)("checks a retryable save again at deletion commit with %s", async condition => {
  const { f, operation, root, backup, journal, hasKey } = await loginFreeInstallation();
  seedRetryableSave(join(root, "state.db"), condition);
  const erase = () => f.runtime.storage.settlement.deleteLoggedOutAccount(operation);
  if (condition === "proved absence") {
    erase();
    assert.equal(existsSync(root), false);
    assert.equal(hasKey(), false);
    return;
  }
  assert.throws(erase, error => error instanceof Error && error.cause instanceof Error && error.cause.message === "account-deletion-unresolved-write");
  assert.equal(existsSync(join(root, "state.db")), true);
  assert.equal(existsSync(backup), true);
  assert.equal(hasKey(), true);
  assert.equal(existsSync(journal), false);
});

async function pendingLogoutInventory(condition: SaveCase) {
  const f = await createBoundProfileFixture();
  onTestFinished(() => f.close());
  const { machine, path } = f;
  const { session, settlement } = createProfileSessionPorts({ admission: machine, machineRoot: machine.stateRoot,
    activity: { hasUnquiescedWork: () => true },
    prepareLogout(_profileId, owner) {
      using database = AuthorityDatabase.open(owner, { path, busyTimeoutMs: 250, migrationOwner: "pending-logout" });
      if (database.authority.runtimeConfig.get() === undefined) database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
      return { source: database.logout.capturePendingLogoutSource(), intentFailed(error): never { throw error; } };
    } });
  const at = systemClock.now().toISOString();
  const active = session.openInstallationPerson({ at });
  assert.ok(active.state === "active");
  const pending = settlement.beginErasure(active.token, { at });
  assert.ok(pending.state === "cancelling" && pending.operationId !== undefined);
  const operation = LogoutOperationSchema.parse(JSON.parse(readFileSync(join(machine.stateRoot, "machine", "operations", `${pending.operationId}.json`), "utf8")));
  session.close();
  seedRetryableSave(path, condition);
  const owner = machine.profiles.admitProfileSettlement(operation.operationId);
  const restore = machine.machine.beginOfflineMaintenance();
  const stopped = machine.logout.forStoppedLogoutSettlement(owner, operation, restore);
  try { return AuthorityDatabase.stopped.readProfileMaintenanceInventory(stopped); }
  finally {
    restore.release();
    stopped.release();
    owner.release();
  }
}

it.each(saveCases)("checks a retryable save in the pending logout inventory with %s", async condition => {
  const facts = await pendingLogoutInventory(condition);
  assert.equal(facts.writeIntents[0]?.status, "retryable");
  assert.equal(facts.runs[0]?.lifecycle.state, condition === "unfinished run" ? "queued" : "terminal");
  if (condition === "proved absence") {
    assert.deepEqual(logoutBlockingWrites(facts), []);
    assert.doesNotThrow(() => assertLogoutResourcesClosed(facts));
    return;
  }
  assert.deepEqual(logoutBlockingWrites(facts), facts.writeIntents);
  assert.throws(() => assertLogoutResourcesClosed(facts), /credential-maintenance-custody-unproved/u);
});
