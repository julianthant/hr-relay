import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { publish } from "../../../../src/backend/storage/admission/store-witness-publication.js";
import * as privatePath from "../../../../src/backend/storage/private-path.js";
import { createGeneratedArtifactRepository } from "../../../../src/backend/storage/sqlite/generated-artifacts.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { withReadonlyAuthoritySnapshot } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { witnessDigest } from "../../../../src/backend/storage/sqlite/restore-fence-digest.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import * as witnesses from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import * as closure from "../../../../src/backend/storage/source-closure.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { isOfflineMaintenanceOperationActive } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { OfflineAuthorityRestoreService } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import type { createBoundProfileFixture } from "../../helpers/admission-fixture.js";

const { inspectStoppedStore, requireStoreWitness, storeOwner } = witnesses;
type Fixture = Awaited<ReturnType<typeof createBoundProfileFixture>>;
type Store = ReturnType<typeof storeOwner>;
type Database = Parameters<typeof witnesses.withProjectionWitness>[1];
type Sqlite = Readonly<{ open(path: string): Database; close(database: Database): void }>;

function changeExport(path: string, prior: ReturnType<typeof requireStoreWitness>, sqlite: Sqlite) {
  using database = sqlite.open(path);
  const exports = createGeneratedArtifactRepository({ database, mutate: work => work().result }).exports;
  exports.register({
    exportId: randomUUID(), requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: "2026-11-02T12:00:00.000Z",
    request: { requestVersion: 3, selection: { kind: "activity", from: "2026-11-01", to: "2026-11-02", snapshotToken: "as1.synthetic.snapshot" } },
  });
  assert.equal(inspectNativeAuthority(database, prior.schemaVersion, false, true).authorityGeneration, prior.generation);
  assert.notEqual(witnessDigest(database, prior.version), prior.fences);
}

function interruptPublication(store: Store, pin: string) {
  const replace = privatePath.replacePrivateFile, stop = new Error("interrupted witness publication");
  const hook = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((stage, target) => {
    replace(stage, target);
    if (target === pin) throw stop;
  });
  try { assert.throws(() => inspectStoppedStore(store, "stop"), stop); }
  finally { hook.mockRestore(); }
}

export function projectionWitness(f: Fixture, version: 1 | 2, removeSearch: (database: Database) => void, sqlite: Sqlite) {
  const { path, stateRoot } = f, profileId = f.admission.profileBinding.profileId;
  const store = storeOwner(f.machine, profileId), machine = join(store.stateRoot, "machine");
  const name = "stopped-store-" + profileId, pin = join(store.control, name + ".pin"), witness = join(machine, name + ".json");
  const marker = join(store.control, name + ".enrolled"), lock = join(store.control, name + ".lock");
  const backups = join(stateRoot, "backups", "authority");
  f.admission.release();
  const image = requireStoreWitness(store, path);
  if (version === 1) {
    const legacy = { ...image, version, fences: withReadonlyAuthoritySnapshot(path, database => witnessDigest(database, version)) };
    const files = { pin, witness, key: readFileSync(join(machine, "authority-seal-key")) };
    publish(files, "witness", legacy);
    publish(files, "pin", { current: legacy });
    writeFileSync(marker, profileId);
  }
  const prior = requireStoreWitness(store, path);
  assert.equal(prior.version, version);
  {
    using database = sqlite.open(path);
    assert.equal(witnessDigest(database, version), prior.fences);
    removeSearch(database);
  }
  const files = [path, pin, witness, marker];
  const good = files.map(file => readFileSync(file));
  const watched = [...files, lock, join(stateRoot, "timeline.db"), join(stateRoot, "dashboard.db"),
    join(store.control, "journal.json"), ...["state.db", "timeline.db", "dashboard.db"]
    .flatMap(base => ["-wal", "-shm", "-journal"].map(suffix => join(stateRoot, base + suffix)))];
  return {
    store, profileId, prior,
    closeDatabase: (database: Database) => sqlite.close(database),
    disturb(scenario: string) {
      if (scenario === "changed") changeExport(path, prior, sqlite);
      if (scenario === "pending") interruptPublication(store, pin);
      if (scenario === "missing") unlinkSync(witness);
      if (scenario === "locked") writeFileSync(lock, JSON.stringify({ nonce: randomUUID() }), { flag: "wx", mode: 0o600 });
    },
    snapshot() {
      return {
        bytes: watched.map(file => existsSync(file) ? readFileSync(file) : undefined),
        backups: existsSync(backups) ? readdirSync(backups).sort().map(file => [file, readFileSync(join(backups, file))]) : undefined,
      };
    },
    recover() {
      if (existsSync(lock)) unlinkSync(lock);
      files.forEach((file, index) => writeFileSync(file, good[index], { mode: 0o600 }));
    },
  };
}

type Fault = "rollback" | "close" | "both" | "committed" | "after-commit";

function projectionFault(fault: Fault) {
  const rollback = new Error("synthetic rollback failure"), close = new Error("synthetic close failure");
  const afterCommit = new closure.AuthoritySourceClosureUnprovedError([new Error("synthetic postcommit failure")]);
  const original = witnesses.withProjectionWitness;
  const attempts: string[] = [], errors: unknown[] = [];
  const check = vi.spyOn(witnesses, "withProjectionWitness").mockImplementation((admission, database, repair) => {
    const exec = database.exec.bind(database), finish = database.close.bind(database);
    vi.spyOn(database, "exec").mockImplementation(sql => {
      if (sql === "ROLLBACK" || sql === "COMMIT") attempts.push(sql);
      if (sql === "ROLLBACK" && (fault === "rollback" || fault === "both")) throw rollback;
      exec(sql);
      if (sql === "COMMIT" && fault === "after-commit") throw afterCommit;
    });
    vi.spyOn(database, "close").mockImplementation(() => {
      attempts.push("close");
      if (fault !== "rollback") throw close;
      finish();
    });
    try { original(admission, database, repair); }
    catch (error) {
      errors.push(error);
      throw error;
    }
  });
  return { check, attempts, errors, afterCommit, rollback, close };
}

function checkFailure(fault: Fault, injected: ReturnType<typeof projectionFault>, failure: unknown) {
  const { attempts, afterCommit, rollback, close } = injected;
  const errors = [...injected.errors];
  const committed = fault === "committed" || fault === "after-commit";
  assert.deepEqual(attempts, [committed ? "COMMIT" : "ROLLBACK", "close"]);
  if (!committed) assert.ok(errors[0] instanceof witnesses.StoreWitnessRefused);
  if (fault === "after-commit") assert.equal(errors[0], afterCommit);
  assert.equal(errors.length, fault === "committed" ? 0 : 1);
  if (fault === "rollback" || fault === "both") errors.push(rollback);
  if (fault !== "rollback") errors.push(close);
  assert.ok(failure instanceof closure.AuthoritySourceClosureUnprovedError);
  assert.equal(failure.cause, errors[0]);
  assert.equal(failure.errors.length, errors.length);
  errors.forEach((error, index) => assert.equal(failure.errors[index], error));
}

async function releaseProjectionCustody(owners: object | undefined, child: RuntimeAdmission | undefined, primary: unknown) {
  assert.ok(owners && "machine" in owners && owners.machine instanceof RuntimeAdmission);
  const machine = owners.machine, recovery = closure.createBrowserSourceRecovery();
  assert.ok(child && "owned" in owners);
  assert.deepEqual(owners.owned, [child]);
  assert.throws(() => machine.release(), error => {
    assert.ok(error instanceof closure.AuthoritySourceClosureUnprovedError);
    recovery.retain(error);
    return true;
  });
  if (primary instanceof closure.AuthoritySourceClosureUnprovedError) recovery.retain(primary);
  await recovery.prove(async () => {
    child.release();
    machine.release();
  });
}

export async function checkProjectionCleanup(f: Fixture, fault: Fault, proof: ReturnType<typeof projectionWitness>, start: () => Promise<void>) {
  const { lifetime, workspace } = f;
  if (fault !== "committed" && fault !== "after-commit") proof.disturb("changed");
  const inspect = vi.spyOn(AuthorityDatabase.stopped, "inspectRegisteredPersonAtStartup");
  const repair = vi.spyOn(AuthorityDatabase.stopped, "repairMissingRunSearchProjection");
  const restore = vi.spyOn(OfflineAuthorityRestoreService.prototype, "restoreNewest");
  const backup = vi.spyOn(AuthorityBackupService.prototype, "request");
  const retain = vi.spyOn(closure, "retainAuthoritySourceClosure");
  const injected = projectionFault(fault);
  try {
    await assert.rejects(start(), error => {
      assert.ok(error instanceof Error && error.cause instanceof AggregateError);
      const held = error.cause.cause;
      assert.ok(held instanceof closure.AuthoritySourceClosureUnprovedError);
      checkFailure(fault, injected, held.cause);
      assert.throws(() => lifetime.assertSourceCustody(), reason => reason === held.cause);
      return true;
    });
    lifetime.assertHeld();
    assert.throws(() => lifetime.beginOfflineMaintenance(workspace), closure.hasUnprovedSourceClosure);
    assert.deepEqual(inspect.mock.calls.map(([, id]) => id), [proof.profileId]);
    assert.equal(restore.mock.calls.length, 0);
    assert.equal(backup.mock.calls.length, 0);
    assert.equal(repair.mock.calls.length, 1);
    assert.equal(injected.check.mock.calls.length, 1);
    const call = repair.mock.calls[0], database = injected.check.mock.calls[0]?.[1];
    assert.ok(call && database);
    assert.equal(isOfflineMaintenanceOperationActive(call[1]), true);
    assert.equal(database.isOpen, fault !== "rollback");
    assert.ok(retain.mock.calls.some(([, owner]) => owner.database === database));
  } finally {
    const database = injected.check.mock.calls[0]?.[1];
    const owners = retain.mock.calls.find(([, owner]) => owner.admission && "owned" in owner.admission)?.[1].admission;
    const child = repair.mock.calls[0]?.[0];
    for (const spy of [inspect, repair, restore, backup, retain, injected.check]) spy.mockRestore();
    if (database?.isOpen) proof.closeDatabase(database);
    await releaseProjectionCustody(owners, child, injected.errors[0]);
  }
}
