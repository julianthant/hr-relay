import { Entry } from "@napi-rs/keyring";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname,join,sep } from "node:path";
import type { RuntimeAdmission as RuntimeAdmissionType } from "../../../src/backend/storage/admission/admission.js";
import { contains } from "./source-retention-assertions.js";
import { FakeKeyringEntry } from "../helpers/credential-keychain-fake.js";

const actualEntry: unknown = Entry;
if (actualEntry !== FakeKeyringEntry || process.env.RELAY_TEST_KEYCHAIN === undefined
  || !process.env.NODE_OPTIONS?.includes("credential-keychain-process-preload.mjs")) throw new Error("retention-worker-fake-keychain-required");
if (!process.connected || process.send === undefined) throw new Error("retention-worker-ipc-required");
const { z } = await import("zod");
const [port, workspace, profileId, scenario, crashNonce] = z.tuple([z.coerce.number().int().positive().max(65535), z.string().min(1), z.uuid(),
  z.enum(["readonly-native-close", "worker-native-open", "writer-close", "duo-read-first", "duo-read-second", "stopped-head-close", "protected-source", "chatgpt-source", "account-projection", "stopped-control-snapshot-disposal", "stopped-upgrade-service", "stopped-upgrade-command", "setup-protected-close", "startup-upgrade-key-close", "startup-upgrade-service-inspection", "startup-upgrade-binding-inspection", "startup-upgrade-unproved-close", "startup-upgrade-closed-publication-refusal", "protected-crash-before", "protected-crash-after", "logout-prepared", "logout-commit-intent", "logout-after-commit", "logout-done", "logout-ready", "logout-unlink", "logout-writer-close", "logout-third-image", "logout-resume", "logout-unknown-copy", "logout-live-process", "logout-browser-root", "logout-key-replacement", "logout-snapshot-disposal", "logout-process-observation", "logout-seed", "logout-seed-unknown", "logout-seed-predecessor", "logout-seed-predecessor-unknown", "logout-seed-predecessor-collision", "logout-collision", "logout-predecessor-windows-refusal", "logout-unknown", "logout-browser-busy", "logout-browser-unproved", "logout-process-root-copy", "logout-exited-process", "logout-exit-only", "browser-root-native-success", "browser-root-busy", "browser-root-close-unproved", "browser-root-stage-close", "browser-root-observed-publication", "browser-root-rm-refusal", "browser-root-unknown-seed", "browser-root-unknown-resume"]), z.uuid().optional()]).parse(process.argv.slice(2));
const { WorkerRuntimeLifetimeLock, isOfflineMaintenanceOperationActive } = await import("../../../src/backend/storage/admission/lifetime-lock.js");
const { acquireSharedRuntimeAdmission, RuntimeAdmission } = await import("../../../src/backend/storage/admission/admission.js");
const { createCanonicalCredentials, captureStoppedCanonicalCredentialHead } = await import("../../../src/backend/storage/configuration/canonical-credential-store.js");
const { hasUnprovedSourceClosure, retainAuthoritySourceClosure, AuthoritySourceClosureUnprovedError } = await import("../../../src/backend/storage/source-closure.js");
const { createCredentialStore } = await import("../../../src/backend/storage/configuration/credential-store.js"), { CredentialStoreCommitUncertainError } = await import("../../../src/models/config/credential-commit-error.js");
const { createChatGptCredentialRepository, ChatGptCredentialError } = await import("../../../src/backend/storage/configuration/chatgpt-credential-repository.js");
const { createChatGptAccountService } = await import("../../../src/backend/accounts/chatgpt-account-service.js");
const { ProtectedSettingsApplyInputSchema, PROTECTED_SETTINGS_SCHEMA_HASH } = await import("../../../src/models/config/protected-settings.js");
const { manualClock } = await import("../../../src/rules/time/clock.js");
const { randomUUID } = await import("node:crypto");
if (scenario.startsWith("logout-")) {
  try {
    const { runLogoutRetentionCase } = await import("./logout-retention-cases.js");
    await runLogoutRetentionCase({ scenario, workspace, profileId, crashNonce, workerEntry: import.meta.filename });
  }
  catch (error) {
    const { createRetentionFailureFrame } = await import("../helpers/credential-source-retention.js");
    process.send(createRetentionFailureFrame(scenario, error));
  }
  await new Promise<never>(() => { setInterval(() => {}, 1000); });
}
const lifetime = await WorkerRuntimeLifetimeLock.receive(port, () => { process.exit(91); });
const clock = manualClock(new Date("2026-11-01T12:00:00.000Z"));
function frameRevision(path: string): number {
  return z.object({ revision: z.number().int().nonnegative() }).parse(JSON.parse(fs.readFileSync(path, "utf8"))).revision;
}
function caught(work: () => unknown): unknown {
  try { work(); } catch (error) { return error; }
  assert.fail("expected retained source failure");
}
async function assertRetained(admission: RuntimeAdmissionType, machine: RuntimeAdmissionType, owner: { assertHeld(): void; close?: () => Promise<void>; assertRuntimeAvailable(): void },
  { failure, source, stateRoot }: { failure: unknown; source: unknown; stateRoot: string }) {
  assert.equal(hasUnprovedSourceClosure(failure), true);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(hasUnprovedSourceClosure(caught(() => admission.release())), true);
    assert.equal(hasUnprovedSourceClosure(caught(() => machine.release())), true);
    if (owner.close !== undefined) await assert.rejects(owner.close(), error => hasUnprovedSourceClosure(error) && contains(error, source));
  }
  owner.assertHeld(); assert.throws(() => owner.assertRuntimeAvailable(), error => hasUnprovedSourceClosure(error));
  assert.equal(fs.existsSync(stateRoot), true);
}
async function runCurrent() {
  const machine = acquireSharedRuntimeAdmission(workspace, lifetime), admission = machine.profiles.admitProfile(profileId);
  const owner = createCanonicalCredentials(admission), path = join(admission.stateRoot, "credentials", "protected.json");
  if (scenario === "protected-crash-before" || scenario === "protected-crash-after") {
    const nonce = z.uuid().parse(crashNonce);
    const input = ProtectedSettingsApplyInputSchema.parse({ commandId: "11111111-1111-4111-8111-111111111111", writeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      commandFingerprint: "1".repeat(64), expectedRevision: createCredentialStore({ admission, stateRoot: admission.stateRoot }).read().revision,
      protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, updatedAt: "2026-09-06T12:00:00.000Z",
      entries: { ucpathPassword: { set: "credential-store-private-one" } } });
    const store = createCredentialStore({ admission, stateRoot: admission.stateRoot, hooks: {
      [scenario === "protected-crash-before" ? "beforeRename" : "afterRename"]() {
        fs.writeFileSync(join(workspace, `.credential-publication-${nonce}.json`), JSON.stringify({ nonce, scenario,
          commandId: input.commandId, expectedRevision: input.expectedRevision }), { mode: 0o600, flag: "wx", flush: true });
        process.kill(process.pid, "SIGKILL");
      }
    } });
    store.apply(input);
    assert.fail("publication crash boundary did not terminate the child");
  }
  if (scenario === "readonly-native-close") return runReadonlyClose(admission, machine);
  if (scenario === "protected-source" || scenario === "chatgpt-source") return runCredentialSource(admission, machine, path);
  return runNativeClose(admission, machine, owner, path);
}
async function runReadonlyClose(admission: RuntimeAdmissionType, machine: RuntimeAdmissionType) {
  const { DatabaseSync } = await import("node:sqlite");
  const { withAuthorityDatabaseReadOnly } = await import("../../../src/backend/storage/sqlite/readonly-authority-snapshot.js");
  const stateRoot = admission.stateRoot, path = join(stateRoot, "state.db"), before = fs.readFileSync(path);
  const primary = new Error("read-callback-refused"), cleanup = new Error("native-copy-close-refused");
  const close = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).close.value;
  assert.ok(close);
  const owner: { database?: InstanceType<typeof DatabaseSync> } = {};
  let directory: string | undefined, closes = 0, failure: unknown;
  DatabaseSync.prototype.close = function (this: InstanceType<typeof DatabaseSync>) {
    const location = this.location(); assert.ok(location); assert.equal(location.endsWith(`${sep}authority.sqlite`), true);
    directory = dirname(location); owner.database = this; closes++; throw cleanup;
  };
  syncBuiltinESMExports();
  try { withAuthorityDatabaseReadOnly(admission, path, () => { throw primary; }); }
  catch (error) { failure = error; }
  finally { DatabaseSync.prototype.close = close; syncBuiltinESMExports(); }
  assert.ok(failure instanceof AuthoritySourceClosureUnprovedError);
  assert.deepEqual(failure.errors, [primary, cleanup]); assert.equal(failure.cause, primary);
  const database = owner.database;
  assert.equal(closes, 1); assert.ok(database); assert.ok(directory);
  assert.equal(database.prepare("SELECT 1 AS live").get()?.live, 1);
  assert.equal(fs.lstatSync(directory).isDirectory(), true); assert.deepEqual(fs.readFileSync(path), before);
  await assertRetained(admission, machine, lifetime, { failure, source: cleanup, stateRoot });
  assert.equal(database.prepare("SELECT 1 AS live").get()?.live, 1);
  assert.equal(fs.existsSync(directory), true); assert.deepEqual(fs.readFileSync(path), before);
  process.send?.({ ownedSnapshot: directory });
}
async function runCredentialSource(admission: RuntimeAdmissionType, machine: RuntimeAdmissionType, path: string) {
  const source = retainAuthoritySourceClosure([new Error("synthetic private source closure")], {});
  if (scenario === "protected-source") {
    const store = createCredentialStore({ admission, stateRoot: admission.stateRoot, hooks: { afterRename() { throw source; } } });
    const before = store.read();
    const input = ProtectedSettingsApplyInputSchema.parse({ commandId: randomUUID(), writeId: randomUUID(), commandFingerprint: "a".repeat(64),
      expectedRevision: before.revision, protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, updatedAt: clock.now().toISOString(), entries: {} });
    const error = caught(() => store.apply(input)); assert.ok(error instanceof CredentialStoreCommitUncertainError); assert.ok(contains(error, source));
    assert.equal(frameRevision(path), before.revision + 1);
    await assertRetained(admission, machine, lifetime, { failure: error, source, stateRoot: admission.stateRoot });
  } else {
    const repository = createChatGptCredentialRepository({ admission, stateRoot: admission.stateRoot, afterRename() { throw source; } });
    let error: unknown;
    try { await repository.withLock(async tx => tx.replace({ schemaVersion: 1, revision: 1, hostId: `urn:uuid:${randomUUID()}`, clientId: null, registration: null, session: null }, null)); }
    catch (failure) { error = failure; }
    assert.ok(error instanceof ChatGptCredentialError); assert.equal(error.code, "CHATGPT_CREDENTIAL_UNCERTAIN");
    assert.equal(error.message.includes("synthetic private"), false); assert.ok(contains(error, source));
    assert.equal(frameRevision(join(admission.stateRoot, "credentials", "chatgpt-account.json")), 1);
    await assertRetained(admission, machine, lifetime, { failure: error, source, stateRoot: admission.stateRoot });
  }
}
async function runNativeClose(admission: RuntimeAdmissionType, machine: RuntimeAdmissionType, owner: ReturnType<typeof createCanonicalCredentials>, path: string) {
  const targetPath = scenario === "writer-close" ? join(machine.stateRoot, "machine", "credential-keys", `.${profileId}.writer.lock`)
    : scenario === "account-projection" ? join(admission.stateRoot, "credentials", "chatgpt-account.json")
      : join(machine.stateRoot, "machine", "duo-credentials", `${profileId}.json`);
  const before = fs.readFileSync(scenario === "writer-close" ? path : targetPath), close = fs.closeSync, stat = fs.fstatSync, rename = fs.renameSync;
  let descriptor: number | undefined, hits = 0, published = false;
  const source = new Error("synthetic actual native close refusal");
  fs.renameSync = (from, to) => { rename(from, to); if (String(to) === path) published = true; };
  fs.closeSync = value => {
    const opened = stat(value), target = fs.lstatSync(targetPath, { throwIfNoEntry: false });
    if (descriptor === undefined && target !== undefined && opened.dev === target.dev && opened.ino === target.ino
      && (scenario !== "writer-close" || published) && ++hits === (scenario === "duo-read-second" ? 2 : 1)) { descriptor = value; throw source; }
    close(value);
  };
  syncBuiltinESMExports();
  const account = scenario === "account-projection" ? createChatGptAccountService({ admission, stateRoot: admission.stateRoot, clock }) : undefined;
  let failure: unknown;
  if (account !== undefined) {
    const state = account.readAccount();
    assert.deepEqual(state, { state: "unavailable", code: "CHATGPT_CREDENTIAL_UNAVAILABLE", message: "ChatGPT credentials could not be read or saved safely." });
    assert.equal(JSON.stringify(state).includes(source.message), false);
    for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(account.close(), error => {
      failure = error; return hasUnprovedSourceClosure(error) && contains(error, source);
    });
  } else if (scenario === "writer-close") {
    const current = owner.readRecord("protected"); assert.ok(current);
    failure = caught(() => owner.replaceRecord("protected", current.revision, current.value));
    assert.ok(failure instanceof Error && "code" in failure); assert.equal(failure.code, "CREDENTIAL_UNCERTAIN");
    assert.equal(frameRevision(path), current.revision + 1);
  } else {
    if (scenario === "duo-read-second") owner.readRecord("duo");
    failure = caught(() => owner.readRecord("duo"));
  }
  fs.closeSync = close; fs.renameSync = rename; syncBuiltinESMExports();
  assert.ok(descriptor !== undefined); assert.ok(contains(failure, source));
  const target = fs.lstatSync(targetPath); assert.equal(stat(descriptor).ino, target.ino); assert.equal(stat(descriptor).dev, target.dev);
  if (scenario === "writer-close") { assert.equal(target.nlink, 1); assert.notDeepEqual(fs.readFileSync(path), before); }
  else assert.deepEqual(fs.readFileSync(targetPath), before);
  await assertRetained(admission, machine, lifetime, { failure, source, stateRoot: admission.stateRoot });
  assert.equal(stat(descriptor).ino, target.ino);
}
async function runWorkerNativeOpening() {
  const { DatabaseSync } = await import("node:sqlite");
  const { createBoundProfileFixture, boundProfileCredentials } = await import("../helpers/admission-fixture.js");
  const { composeWorkerRuntime } = await import("../../../src/backend/app/composition/worker-compose.js");
  const { composeSelectedProfileStorage } = await import("../../../src/backend/app/composition/profile-runtime.js");
  const { RuntimeCustodyUncertainError } = await import("../../../src/backend/storage/maintenance/startup-person-stores.js");
  const { AuthorityDatabase } = await import("../../../src/backend/storage/sqlite/authority-database.js");
  const { rebuildRuntimeIsolation } = await import("../../../src/backend/app/config/runtime-isolation.js");
  const root = join(workspace, `.worker-native-open-${z.uuid().parse(crashNonce)}`);
  const f = await createBoundProfileFixture({ workspace: root });
  fs.copyFileSync("package.json", join(root, "package.json"));
  const initialized = composeSelectedProfileStorage({ machineAdmission: f.machine, admission: f.admission,
    credentials: boundProfileCredentials(f.admission), clock, hostFacts: { primaryDisplay: null } });
  await initialized.account.close(); initialized.database.close();
  const raw = new DatabaseSync(f.path);
  try { raw.exec("CREATE TABLE unowned_authority(id TEXT)"); } finally { raw.close(); }
  const before = fs.readFileSync(f.path), source = new Error("synthetic native opening close refusal");
  const open = AuthorityDatabase.open.bind(AuthorityDatabase), nativeClose = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).close.value, fileOpen = fs.openSync;
  assert.ok(nativeClose);
  const owner: { native?: InstanceType<typeof DatabaseSync> } = {};
  let issued: RuntimeAdmissionType | undefined, credentialReads = 0, browsers = 0;
  AuthorityDatabase.open = (admission, ...args) => { issued = admission; return open(admission, ...args); };
  DatabaseSync.prototype.close = function (this: InstanceType<typeof DatabaseSync>) {
    if (issued !== undefined && this.location() === f.path) { owner.native = this; throw source; }
    return nativeClose.call(this);
  };
  fs.openSync = (...args) => { if (String(args[0]) === join(f.stateRoot, "credentials", "protected.json")) credentialReads++; return fileOpen(...args); };
  syncBuiltinESMExports();
  let failure: unknown;
  try {
    try { await composeWorkerRuntime({ lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation,
      args: ["person-lookup", "--pool-index", "1", "--drain"], repoRoot: root, clock, env: {},
      sessionFactory: { probeProfile: async () => undefined, open: async () => { browsers++; throw new Error("unrequested browser effect"); } } }); }
    catch (error) { failure = error; }
  } finally { AuthorityDatabase.open = open; DatabaseSync.prototype.close = nativeClose; fs.openSync = fileOpen; syncBuiltinESMExports(); }
  assertOpeningFailure(failure, source, RuntimeCustodyUncertainError);
  const native = owner.native;
  assert.equal(credentialReads, 0); assert.equal(browsers, 0); assert.ok(native); assert.ok(issued);
  assert.equal(native.prepare("SELECT 1 AS value").get()?.value, 1);
  assert.deepEqual(fs.readFileSync(f.path), before);
  assert.deepEqual(native.prepare("SELECT * FROM worker_slots").all(), []);
  issued.assertLive();
  await assertRetained(issued, f.machine, f.lifetime, { failure, source, stateRoot: f.stateRoot });
  assert.equal(native.prepare("SELECT 1 AS value").get()?.value, 1);
}
function assertOpeningFailure(failure: unknown, source: Error,
  RuntimeCustodyUncertainError: typeof import("../../../src/backend/storage/maintenance/startup-person-stores.js").RuntimeCustodyUncertainError) {
  assert.ok(failure instanceof RuntimeCustodyUncertainError); assert.equal(failure.errors.length, 1);
  const closure: unknown = failure.errors[0];
  assert.ok(closure instanceof AuthoritySourceClosureUnprovedError); assert.equal(failure.cause, closure);
  const causes: readonly unknown[] = closure.errors;
  assert.equal(causes.length, 2); assert.ok(causes[0] instanceof Error);
  assert.match(causes[0].message, /authority-native-schema-shape-mismatch/u);
  assert.equal(closure.cause, causes[0]); assert.equal(causes[1], source);
}
async function runStoppedHead() {
  const { createBoundProfileFixture } = await import("../helpers/admission-fixture.js");
  const ownedWorkspace = join(workspace, "retention-stopped-head"); fs.mkdirSync(ownedWorkspace, { mode: 0o700 });
  const f = await createBoundProfileFixture({ workspace: ownedWorkspace });
  const path = join(f.machine.stateRoot, "machine", "credential-keys", `${f.admission.profileBinding.profileId}.json`), before = fs.readFileSync(path), target = fs.lstatSync(path);
  const id = f.admission.profileBinding.profileId; f.admission.release();
  const operation = f.machine.machine.beginOfflineMaintenance(), stopped = f.machine.profiles.admitStoppedProfile(id, operation);
  const close = fs.closeSync, stat = fs.fstatSync, source = new Error("synthetic stopped head close refusal"); let descriptor: number | undefined;
  fs.closeSync = value => { const opened = stat(value); if (descriptor === undefined && opened.dev === target.dev && opened.ino === target.ino) { descriptor = value; throw source; } close(value); };
  syncBuiltinESMExports();
  const failure = caught(() => captureStoppedCanonicalCredentialHead(stopped, operation));
  fs.closeSync = close; syncBuiltinESMExports();
  assert.ok(descriptor !== undefined); assert.equal(stat(descriptor).ino, target.ino);
  assert.throws(() => operation.assertHeld(), error => contains(error, source)); assert.throws(() => f.machine.machine.beginOfflineMaintenance());
  assert.deepEqual(fs.readFileSync(path), before);
  await assertRetained(stopped, f.machine, f.lifetime, { failure, source, stateRoot: f.stateRoot });
  assert.equal(stat(descriptor).dev, target.dev); assert.equal(stat(descriptor).ino, target.ino);
}
async function runStoppedSnapshot() {
  const { createHistoricalIncompleteProfileFixture } = await import("../fixtures/storage/historical-incomplete-profile-fixture.js");
  const { writeStoppedProfileControlPredecessor } = await import("../fixtures/storage/stopped-profile-control-predecessor.js");
  const { releaseStoppedMachineControlUpgrade } = await import("../../../src/backend/storage/maintenance/upgrade.js");
  const f = await createHistoricalIncompleteProfileFixture();
  process.send?.({ ownedWorkspace: f.workspace });
  writeStoppedProfileControlPredecessor(f, 1);
  const sources = [f.databasePath, f.controlPath].map(path => ({ path, bytes: fs.readFileSync(path) }));
  const maintenance = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, f.lifetime), restore = maintenance.machine.maintenanceOperation(); assert.ok(restore);
  const control = maintenance.machine.beginStoppedMachineControlUpgrade(restore), id = control.registeredProfileIds()[0]; assert.ok(id);
  control.profileInventory(id);
  const remove = fs.rmSync; let snapshotDirectory: string | undefined, disposals = 0;
  const source = new Error("synthetic stopped snapshot disposal refusal");
  fs.rmSync = (path, options) => {
    if (String(path).includes("relay-readonly-authority-")) { snapshotDirectory = String(path); disposals++; throw source; }
    remove(path, options);
  };
  syncBuiltinESMExports();
  const failure = caught(() => releaseStoppedMachineControlUpgrade(control, restore, true));
  assert.equal(hasUnprovedSourceClosure(failure), true); assert.ok(contains(failure, source)); assert.ok(snapshotDirectory);
  const snapshotPath = join(snapshotDirectory, "authority.sqlite"), snapshotBytes = fs.readFileSync(snapshotPath), snapshotIdentity = fs.lstatSync(snapshotPath);
  assert.equal(isOfflineMaintenanceOperationActive(restore), true);
  assert.throws(() => restore.assertHeld(), error => contains(error, source)); f.lifetime.assertHeld();
  assert.throws(() => maintenance.machine.beginOfflineMaintenance()); assert.throws(() => RuntimeAdmission.issue.acquireMachine(f.workspace, "shared", f.lifetime));
  const repeated = caught(() => releaseStoppedMachineControlUpgrade(control, restore, true));
  assert.equal(hasUnprovedSourceClosure(repeated), true); assert.ok(contains(repeated, source));
  assert.equal(disposals, 1); assert.deepEqual(fs.readFileSync(snapshotPath), snapshotBytes); assert.equal(fs.lstatSync(snapshotPath).ino, snapshotIdentity.ino);
  for (const source of sources) assert.deepEqual(fs.readFileSync(source.path), source.bytes);
  process.send?.({ ownedSnapshot: snapshotDirectory });
}
try {
  if (scenario.startsWith("browser-root-")) {
    const { runBrowserRootRetentionCase } = await import("./browser-root-retention.js");
    await runBrowserRootRetentionCase({ scenario, workspace, nonce: z.uuid().parse(crashNonce) });
  } else if (scenario.startsWith("startup-upgrade-") || scenario === "stopped-upgrade-service" || scenario === "stopped-upgrade-command") {
    const { runStartupUpgradeRetentionCase, runStoppedUpgradeRetentionCase } = await import("./startup-upgrade-retention-cases.js");
    const nonce = z.uuid().parse(crashNonce);
    if (scenario.startsWith("startup-upgrade-")) {
      await runStartupUpgradeRetentionCase({ scenario, workspace, nonce });
    } else {
      await runStoppedUpgradeRetentionCase({ entry: scenario === "stopped-upgrade-service" ? "service" : "command",
        workspace: join(workspace, `.${scenario}-${nonce}`) });
    }
  } else if (scenario === "worker-native-open") await runWorkerNativeOpening();
  else if (scenario === "setup-protected-close") {
    const { runSetupProtectedClose } = await import("./setup-protected-close-retention.js");
    await runSetupProtectedClose(workspace, crashNonce);
  } else if (scenario === "stopped-head-close") await runStoppedHead();
  else if (scenario === "stopped-control-snapshot-disposal") await runStoppedSnapshot();
  else await runCurrent();
  lifetime.assertHeld();
  process.send({ scenario, assertionsComplete: true, ...(scenario === "worker-native-open" || scenario === "setup-protected-close" || scenario.startsWith("startup-upgrade-") || scenario.startsWith("stopped-upgrade-") || scenario.startsWith("browser-root-") ? { nonce: z.uuid().parse(crashNonce) } : {}),
    ...(scenario === "browser-root-unknown-seed" ? { keychain: FakeKeyringEntry.snapshot() } : {}) });
} catch (error) {
  const { createRetentionFailureFrame } = await import("../helpers/credential-source-retention.js");
  process.send(createRetentionFailureFrame(scenario, error));
}
