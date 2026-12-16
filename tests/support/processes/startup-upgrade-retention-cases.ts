import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { composeStorageCommand } from "../../../src/backend/transports/cli/storage-command.js";
import { RegisteredPersonUpgradeRefusedError } from "../../../src/backend/storage/maintenance/startup-person-stores.js";
import { upgradeRegisteredPersonStores } from "../../../src/backend/app/composition/startup-person-stores.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { profileBrowserClosure } from "../../../src/backend/runtime/browser/profile-browser-closure.js";
import { RuntimeAdmission, acquireSharedRuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { RuntimeAlreadyRunningError, RuntimeLifetimeLock, isOfflineMaintenanceOperationActive, type OfflineMaintenanceOperation } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { upgradeStorage } from "../../../src/backend/storage/maintenance/upgrade.js";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure } from "../../../src/backend/storage/source-closure.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { createHistoricalRegisteredProfileFixture } from "../fixtures/storage/historical-incomplete-profile-fixture.js";
import { createBoundProfileFixture } from "../helpers/admission-fixture.js";
import { chain, installStartupFaults } from "./startup-upgrade-faults.js";

function tree(root: string): unknown {
  return fs.readdirSync(root).sort().map(name => {
    const path = join(root, name), stat = fs.lstatSync(path);
    assert.equal(stat.isSymbolicLink(), false);
    return [name, stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink,
      stat.isDirectory() ? tree(path) : createHash("sha256").update(fs.readFileSync(path)).digest("hex")];
  });
}
const retained = new Set<object>();

function interceptStoppedRemoval(lifetime: RuntimeLifetimeLock, injected: Error) {
  const remove = fs.rmSync;
  let inspecting = false, directory: string | undefined, removals = 0;
  const captured: { operation?: OfflineMaintenanceOperation } = {};
  const begin = Object.getOwnPropertyDescriptors(RuntimeLifetimeLock.prototype).beginOfflineMaintenance.value;
  assert.ok(begin);
  RuntimeLifetimeLock.prototype.beginOfflineMaintenance = function (this: RuntimeLifetimeLock, workspace) {
    const issued = begin.call(this, workspace);
    if (this === lifetime) captured.operation = issued;
    return issued;
  };
  const inspect = AuthorityDatabase.stopped.inspectStoppedUpgrade; assert.ok(inspect);
  Object.assign(AuthorityDatabase.stopped, { inspectStoppedUpgrade: (...args: Parameters<typeof inspect>) => {
    inspecting = true;
    try { return inspect(...args); }
    finally { inspecting = false; }
  } });
  fs.rmSync = (path, options) => {
    if (inspecting && typeof path === "string" && path.includes(`${sep}relay-readonly-authority-`)
      && (directory === undefined || directory === path)) {
      removals++;
      if (directory === undefined) process.send?.({ ownedSnapshot: path });
      directory = path;
      throw injected;
    }
    remove(path, options);
  };
  syncBuiltinESMExports();
  return () => ({ directory, removals, operation: captured.operation });
}

function assertStoppedFailure(entry: "service" | "command", failure: unknown, injected: Error) {
  assert.ok(failure instanceof AuthoritySourceClosureUnprovedError);
  const inspected = entry === "service" ? failure.cause : failure;
  assert.ok(inspected instanceof AuthoritySourceClosureUnprovedError);
  assert.equal(inspected.errors.length, 1);
  assert.equal(inspected.errors[0], inspected.cause);
  let sourceFailure: unknown = inspected;
  const wrappers = new Set<AuthoritySourceClosureUnprovedError>();
  while (sourceFailure instanceof AuthoritySourceClosureUnprovedError && sourceFailure.cause instanceof AuthoritySourceClosureUnprovedError) {
    assert.equal(wrappers.has(sourceFailure), false);
    wrappers.add(sourceFailure);
    assert.deepEqual(sourceFailure.errors, [sourceFailure.cause]);
    sourceFailure = sourceFailure.cause;
  }
  assert.ok(sourceFailure instanceof AuthoritySourceClosureUnprovedError);
  assert.deepEqual(sourceFailure.errors, [injected]);
  assert.equal(sourceFailure.cause, injected);
  if (entry === "service") {
    assert.equal(failure.errors.length, 1);
    assert.equal(failure.errors[0], inspected);
  }
}

export async function runStoppedUpgradeRetentionCase(input: { entry: "service" | "command"; workspace: string }): Promise<void> {
  const f = await createBoundProfileFixture({ pending: "storage", workspace: input.workspace });
  retained.add(f);
  AuthorityDatabase.stopped.initializeProfile(f.admission, systemClock);
  const processLockRoot = join(f.workspace, rebuildRuntimeIsolation.processLockRoot);
  const before = fs.readFileSync(f.path);
  const injected = new Error("upgrade-snapshot-remove-refused");
  const observation = interceptStoppedRemoval(f.lifetime, injected);
  let failure: unknown;
  try {
    if (input.entry === "command") {
      await composeStorageCommand(rebuildRuntimeIsolation, ["upgrade", "--json"], systemClock, { admission: f.admission });
    } else {
      const restore = f.admission.machine.acquireOfflineMaintenance();
      await upgradeStorage(profileBrowserClosure, f.admission, { stateRoot: f.stateRoot, processLockRoot, plan: false }, { clock: systemClock, restore });
    }
  } catch (error) { failure = error; }
  assertStoppedFailure(input.entry, failure, injected);
  const { directory, removals, operation: restore } = observation();
  assert.ok(directory);
  assert.equal(removals, 1);
  assert.equal(fs.existsSync(directory), true);
  assert.deepEqual(fs.readFileSync(f.path), before);
  f.admission.assertLive();
  f.machine.assertLive();

  assert.ok(restore);
  const refused = (error: unknown) => hasUnprovedSourceClosure(error) && chain(error).has(injected);
  if (input.entry === "service") assert.throws(() => f.admission.machine.assertOfflineMaintenance(restore), refused);
  else assert.throws(() => f.admission.machine.maintenanceOperation(), refused);
  assert.equal(isOfflineMaintenanceOperationActive(restore), true);
  assert.throws(() => restore.assertHeld(), refused);
  assert.throws(() => restore.release(), refused);
  assert.throws(() => f.machine.release(), refused);
  await assert.rejects(f.lifetime.close(), refused);
  f.lifetime.assertHeld();
  assert.equal(isOfflineMaintenanceOperationActive(restore), true);
  assert.equal(fs.existsSync(directory), true);
}

type StartupFaults = ReturnType<typeof installStartupFaults>;

function assertStartupFailure(faults: StartupFaults, failure: unknown) {
  const { keyFault, bindingFault, injected, primary, publicationFault } = faults;
  const { descriptor, closeAttempts, exclusive, acquisitions, operation, retainedAdmissions,
    originalClosure, lifetimeClosure, nativeClosed } = faults.state;
  assert.ok(failure instanceof RegisteredPersonUpgradeRefusedError);
  if (keyFault) { assert.ok(descriptor !== undefined); assert.equal(closeAttempts, 1); }
  else { assert.ok(exclusive); exclusive.checks.assertExclusive(); assert.equal(acquisitions, bindingFault ? 1 : 2); }
  assert.ok(operation);
  const retainedOperation: OfflineMaintenanceOperation = operation;
  assert.equal(isOfflineMaintenanceOperationActive(retainedOperation), true);
  assert.throws(() => retainedOperation.assertHeld(), error => hasUnprovedSourceClosure(error) && chain(error).has(injected));
  assert.equal(hasUnprovedSourceClosure(failure), true); assert.equal(chain(failure).has(injected), true);
  if (!keyFault && !bindingFault) {
    const source = [...retainedAdmissions].find(owner => owner !== exclusive); assert.ok(source);
    assert.throws(() => source.release(), error => hasUnprovedSourceClosure(error) && chain(error).has(injected));
  }
  if (keyFault) {
    assert.ok(originalClosure instanceof AuthoritySourceClosureUnprovedError);
    assert.deepEqual(originalClosure.errors, [injected]); assert.equal(originalClosure.cause, injected);
    assert.ok(lifetimeClosure instanceof AuthoritySourceClosureUnprovedError);
    assert.equal(chain(lifetimeClosure).has(originalClosure), true); assert.equal(chain(failure).has(lifetimeClosure), true);
    assert.equal(chain(failure).has(originalClosure), true);
  }
  const exact = [...chain(failure)].find(value => value instanceof AuthoritySourceClosureUnprovedError && value.cause === injected);
  assert.ok(exact instanceof AuthoritySourceClosureUnprovedError); assert.deepEqual(exact.errors, [injected]);
  const leaves = [...chain(failure)].filter(value => value instanceof Error && !(value instanceof AggregateError) && value.cause === undefined);
  assert.deepEqual(new Set(leaves), new Set(publicationFault ? [primary, injected] : [injected]));
  if (publicationFault) {
    const ordered = [...chain(failure)].find(value => value instanceof AggregateError && value.errors[0] === primary);
    assert.ok(ordered instanceof AggregateError); assert.deepEqual(ordered.errors, [primary, exact]); assert.equal(ordered.cause, exact);
    assert.equal(nativeClosed, true); assert.equal(closeAttempts, 1);
  }
}

function assertRetainedSources(faults: StartupFaults, keyIdentity: fs.Stats, keyBytes: Buffer) {
  const { keyFault, unprovedClose, prepare } = faults;
  const { native, nativeClosed, closeAttempts, disposalAttempts, starts, closes, descriptor,
    snapshotDirectory, snapshotIdentity, snapshotBytes } = faults.state;
  if (unprovedClose) { assert.ok(native); assert.equal(nativeClosed, false); assert.equal(closeAttempts, 1); assert.equal(disposalAttempts, 0); }
  else if (!keyFault) assert.equal(disposalAttempts, 1);
  assert.equal(starts, 0); assert.equal(closes, 0);
  if (descriptor !== undefined) {
    assert.deepEqual([fs.fstatSync(descriptor).dev, fs.fstatSync(descriptor).ino], [keyIdentity.dev, keyIdentity.ino]);
    const bytes = Buffer.alloc(keyBytes.length); assert.equal(fs.readSync(descriptor, bytes, 0, bytes.length, 0), bytes.length); assert.deepEqual(bytes, keyBytes);
  }
  if (native !== undefined) {
    const database = native.database;
    if (nativeClosed) assert.throws(() => prepare.call(database, "SELECT 1"));
    else assert.equal(prepare.call(database, "SELECT 1 AS held").get()?.held, 1);
  }
  if (snapshotDirectory !== undefined) {
    const source = join(snapshotDirectory, "authority.sqlite"); assert.ok(snapshotIdentity && snapshotBytes);
    const stat = fs.lstatSync(source);
    assert.deepEqual([stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink, stat.size, stat.mtimeMs, stat.ctimeMs],
      [snapshotIdentity.dev, snapshotIdentity.ino, snapshotIdentity.mode, snapshotIdentity.uid, snapshotIdentity.nlink, snapshotIdentity.size, snapshotIdentity.mtimeMs, snapshotIdentity.ctimeMs]);
    assert.deepEqual(fs.readFileSync(source), snapshotBytes);
  }
}

async function assertRetainedLifetime(faults: StartupFaults, workspace: string, lifetime: RuntimeLifetimeLock) {
  const { state, injected } = faults;
  if (state.exclusive !== undefined) { const owner: RuntimeAdmission = state.exclusive; owner.checks.assertExclusive(); assert.throws(() => owner.release(), error => hasUnprovedSourceClosure(error)); }
  assert.throws(() => acquireSharedRuntimeAdmission(workspace, lifetime));
  assert.throws(() => lifetime.beginOfflineMaintenance(workspace));
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(lifetime.close(), error => hasUnprovedSourceClosure(error) && chain(error).has(injected));
    lifetime.assertHeld();
    if (state.operation !== undefined) { const held: OfflineMaintenanceOperation = state.operation; assert.equal(isOfflineMaintenanceOperationActive(held), true); assert.throws(() => held.assertHeld(), error => hasUnprovedSourceClosure(error) && chain(error).has(injected)); }
    if (state.exclusive !== undefined) state.exclusive.checks.assertExclusive();
    await assert.rejects(async () => {
      const successor = await RuntimeLifetimeLock.acquire(lifetime.port); retained.add(successor);
    }, RuntimeAlreadyRunningError);
  }
}

function assertFinalCustody(faults: StartupFaults, keyIdentity: fs.Stats) {
  const { keyFault, unprovedClose } = faults;
  const { starts, closes, closeAttempts, native, disposalAttempts, descriptor,
    snapshotDirectory, snapshotIdentity, snapshotBytes } = faults.state;
  assert.equal(starts, 0); assert.equal(closes, 0);
  assert.equal(closeAttempts, keyFault || native !== undefined ? 1 : 0);
  assert.equal(disposalAttempts, keyFault || unprovedClose ? 0 : 1);
  if (descriptor !== undefined) {
    assert.deepEqual([fs.fstatSync(descriptor).dev, fs.fstatSync(descriptor).ino], [keyIdentity.dev, keyIdentity.ino]);
  }
  if (snapshotDirectory !== undefined) {
    assert.ok(snapshotIdentity && snapshotBytes);
    const source = join(snapshotDirectory, "authority.sqlite"), current = fs.lstatSync(source);
    assert.deepEqual([current.dev, current.ino], [snapshotIdentity.dev, snapshotIdentity.ino]); assert.deepEqual(fs.readFileSync(source), snapshotBytes);
    process.send?.({ ownedSnapshot: snapshotDirectory });
  }
}

export async function runStartupUpgradeRetentionCase(input: { scenario: string; workspace: string; nonce: string }): Promise<void> {
  const workspace = fs.realpathSync(join(input.workspace, `.${input.scenario}-${input.nonce}`));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const profile = await createHistoricalRegisteredProfileFixture({ sourceVersion: 8, workspace, lifetime });
  const machineRoot = join(workspace, ".tracker", "data");
  retained.add({ profile, lifetime });
  const keyPath = join(machineRoot, "machine", "credential-keys", `${profile.binding.profileId}.json`);
  const keyIdentity = fs.lstatSync(keyPath), keyBytes = fs.readFileSync(keyPath);
  const faults = installStartupFaults(input.scenario, lifetime, keyIdentity);
  const before = tree(profile.stateRoot), databaseBefore = fs.readFileSync(profile.path);
  const canonicalSources = () => ["credential-keys", "credential-operations", "duo-credentials"].map(name => {
    const path = join(machineRoot, "machine", name); return [name, fs.existsSync(path) ? tree(path) : null];
  });
  const canonicalBefore = canonicalSources();
  const controlPath = join(workspace, ".tracker", "control", "profile-registry.json"), controlBefore = fs.readFileSync(controlPath);
  const registryPath = join(machineRoot, "machine", "profiles.json"), registryBefore = fs.readFileSync(registryPath);
  faults.state.keyFaultArmed = true;
  let failure: unknown;
  try { await upgradeRegisteredPersonStores(workspace, lifetime, { primaryDisplay: null }); } catch (error) { failure = error; }
  assertStartupFailure(faults, failure);
  assertRetainedSources(faults, keyIdentity, keyBytes);
  assert.deepEqual(tree(profile.stateRoot), before); assert.deepEqual(fs.readFileSync(profile.path), databaseBefore); assert.deepEqual(fs.readFileSync(keyPath), keyBytes);
  assert.equal(fs.existsSync(join(profile.stateRoot, "backups")), false);
  await assertRetainedLifetime(faults, workspace, lifetime);
  assert.deepEqual(tree(profile.stateRoot), before); assert.deepEqual(fs.readFileSync(keyPath), keyBytes);
  assert.deepEqual(canonicalSources(), canonicalBefore); assert.deepEqual(fs.readFileSync(controlPath), controlBefore); assert.deepEqual(fs.readFileSync(registryPath), registryBefore);
  assertFinalCustody(faults, keyIdentity);
}
