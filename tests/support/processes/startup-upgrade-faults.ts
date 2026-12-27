import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { AuthoritySourceClosureUnprovedError } from "../../../src/backend/storage/source-closure.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { stoppedUpgradeInspection } from "../../../src/backend/storage/sqlite/authority-database/stopped-upgrade-inspection.js";

export function chain(error: unknown): Set<unknown> {
  const seen = new Set<unknown>(), pending = [error];
  while (pending.length) {
    const value = pending.pop(); if (seen.has(value)) continue; seen.add(value);
    if (value instanceof AggregateError) { const errors: readonly unknown[] = value.errors; pending.push(...errors); }
    if (value instanceof Error) pending.push(value.cause);
  }
  return seen;
}

class Observations {
  phase: "service-inspection" | "binding-inspection" | undefined;
  keyFaultArmed = false;
  originalClosure: unknown;
  lifetimeClosure: unknown;
  descriptor?: number;
  closeAttempts = 0;
  disposalAttempts = 0;
  acquisitions = 0;
  starts = 0;
  closes = 0;
  exclusive?: RuntimeAdmission;
  operation?: OfflineMaintenanceOperation;
  snapshotDirectory?: string;
  snapshotIdentity?: fs.Stats;
  snapshotBytes?: Buffer;
  native?: { database: DatabaseSync };
  nativeClosed = false;
  retainedAdmissions = new Set<RuntimeAdmission>();
}

function observeAdmission(state: Observations, lifetime: RuntimeLifetimeLock, injected: Error) {
  const fromLease = RuntimeAdmission.issue.fromInstallationLease;
  RuntimeAdmission.issue.fromInstallationLease = lease => {
    const owner = fromLease(lease);
    if (lease.mode === "exclusive") { state.acquisitions++; state.exclusive = owner; }
    return owner;
  };
  const retain = Reflect.get(RuntimeLifetimeLock.prototype, "retainSourceClosure");
  assert.ok(retain);
  RuntimeLifetimeLock.prototype.retainSourceClosure = function (this: RuntimeLifetimeLock, error) {
    if (this === lifetime && chain(error).has(injected)) {
      state.lifetimeClosure ??= error;
      state.originalClosure ??= [...chain(error)].find(value => value instanceof AuthoritySourceClosureUnprovedError && value.cause === injected);
    }
    retain.call(this, error);
  };
  const inspect = stoppedUpgradeInspection.inspectStoppedUpgrade;
  assert.ok(inspect);
  const observeInspection: typeof inspect = (...args) => {
    state.phase = "service-inspection";
    try { return inspect(...args); }
    catch (error) {
      if (chain(error).has(injected)) state.retainedAdmissions.add(args[0].admission);
      throw error;
    } finally { state.phase = undefined; }
  };
  const inspectBinding = AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup; assert.ok(inspectBinding);
  const observeBinding: typeof inspectBinding = (...args) => {
    state.phase = "binding-inspection";
    try { return inspectBinding(...args); } finally { state.phase = undefined; }
  };
  Object.assign(stoppedUpgradeInspection, { inspectStoppedUpgrade: observeInspection });
  Object.assign(AuthorityDatabase.stopped, { inspectRegisteredPersonAtStartup: observeBinding });
  const begin = Object.getOwnPropertyDescriptors(RuntimeLifetimeLock.prototype).beginOfflineMaintenance.value; assert.ok(begin);
  RuntimeLifetimeLock.prototype.beginOfflineMaintenance = function (this: RuntimeLifetimeLock, path) {
    const result = begin.call(this, path); if (this === lifetime) state.operation = result; return result;
  };
  const emit = Object.getOwnPropertyDescriptors(EventEmitter.prototype).emit.value; assert.ok(emit);
  Server.prototype.emit = function (this: Server, event: string | symbol, ...args: unknown[]) {
    if (event === "listening") state.starts++;
    if (event === "close") state.closes++;
    return emit.call(this, event, ...args);
  };
}

function observeSnapshots(state: Observations, faults: ReturnType<typeof startupFaults>) {
  const { keyFault, bindingFault, publicationFault, primary, unprovedClose, injected } = faults;
  const prepare = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).prepare.value; assert.ok(prepare);
  const databaseClose = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).close.value; assert.ok(databaseClose);
  const snapshotConnection = (database: DatabaseSync) => {
    const rows = prepare.call(database, "PRAGMA database_list").all();
    return rows.some(row => typeof row.file === "string" && row.file.includes(`${sep}relay-readonly-authority-`));
  };
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, ...args) {
    if (!keyFault && state.phase === (bindingFault ? "binding-inspection" : "service-inspection")
      && state.native === undefined && snapshotConnection(this)) {
      state.native = { database: this };
      const row = prepare.call(this, "PRAGMA database_list").all().find(item => typeof item.file === "string" && item.file.includes(`${sep}relay-readonly-authority-`));
      assert.ok(row && typeof row.file === "string"); state.snapshotDirectory = dirname(row.file);
      state.snapshotIdentity = fs.lstatSync(row.file); state.snapshotBytes = fs.readFileSync(row.file);
      if (publicationFault) throw primary;
    }
    return prepare.apply(this, args);
  };
  DatabaseSync.prototype.close = function (this: DatabaseSync) {
    if (this === state.native?.database) {
      state.closeAttempts++;
      if (unprovedClose) throw injected;
      databaseClose.call(this); state.nativeClosed = true; return;
    }
    return databaseClose.call(this);
  };
  return prepare;
}

function observeFiles(state: Observations, faults: ReturnType<typeof startupFaults>, keyIdentity: fs.Stats) {
  const { keyFault, bindingFault, unprovedClose, injected } = faults;
  const close = fs.closeSync, remove = fs.rmSync;
  fs.closeSync = fd => {
    if (keyFault && state.keyFaultArmed && state.descriptor === undefined) {
      const opened = fs.fstatSync(fd);
      if (opened.dev === keyIdentity.dev && opened.ino === keyIdentity.ino) { state.descriptor = fd; state.closeAttempts++; throw injected; }
    }
    close(fd);
  };
  fs.rmSync = (path, options) => {
    const selected = bindingFault ? state.snapshotDirectory === String(path) : state.phase === "service-inspection";
    if (!keyFault && !unprovedClose && selected && String(path).includes(`${sep}relay-readonly-authority-`)
      && (state.snapshotDirectory === undefined || state.snapshotDirectory === String(path))) {
      state.snapshotDirectory = String(path);
      const source = join(state.snapshotDirectory, "authority.sqlite");
      state.snapshotIdentity ??= fs.lstatSync(source); state.snapshotBytes ??= fs.readFileSync(source);
      state.disposalAttempts++; throw injected;
    }
    remove(path, options);
  };
  syncBuiltinESMExports();
}

function startupFaults(scenario: string) {
  const keyFault = scenario === "startup-upgrade-key-close";
  const bindingFault = scenario === "startup-upgrade-binding-inspection";
  const unprovedClose = scenario === "startup-upgrade-unproved-close";
  const publicationFault = scenario === "startup-upgrade-closed-publication-refusal";
  const injected = new Error(`native-${scenario}`), primary = new Error("source-publication-refused");
  return { keyFault, bindingFault, unprovedClose, publicationFault, injected, primary };
}

export function installStartupFaults(scenario: string, lifetime: RuntimeLifetimeLock, keyIdentity: fs.Stats) {
  const faults = startupFaults(scenario);
  const state = new Observations();
  observeAdmission(state, lifetime, faults.injected);
  const prepare = observeSnapshots(state, faults);
  observeFiles(state, faults, keyIdentity);
  return { ...faults, state, prepare };
}
