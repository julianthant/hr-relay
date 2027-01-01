import { inspectStoppedStore, storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
import * as fs from "node:fs";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { addPendingShutdownBackup, createShutdownBackupLaunch, hasPendingShutdownBackup, readPendingShutdownBackup, removePendingShutdownBackup, writePendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { shutdownBackupPendingBeforeLock } from "../../../../src/backend/storage/maintenance/shutdown-markers.js";
import { acquireLifetimeLockAfterShutdownBackup, completePendingShutdownBackup, SHUTDOWN_BACKUP_WAIT_MS } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { RuntimeAlreadyRunningError, RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { retainCleanShutdownBackups } from "../../../../src/backend/storage/maintenance/clean-shutdown-backups.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../src/backend/storage/source-closure.js";
import * as stoppedInventory from "../../../../src/backend/storage/sqlite/authority-database/stopped-inventory-reads.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
vi.mock("node:fs", async original => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, lstatSync: vi.fn(actual.lstatSync) };
});
vi.mock("../../../../src/backend/storage/admission/stopped-store-witness.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../src/backend/storage/admission/stopped-store-witness.js")>(),
  storeOwner: vi.fn((_machine: unknown, profileId: string) => ({ profileId })),
  inspectStoppedStore: vi.fn(),
}));
vi.mock("../../../../src/backend/storage/maintenance/profile-inventory.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../src/backend/storage/maintenance/profile-inventory.js")>(),
  prepareStoppedBackupClosure: vi.fn(),
}));
vi.mock("../../../../src/backend/storage/maintenance/upgrade.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../src/backend/storage/maintenance/upgrade.js")>(),
  backupStoppedAuthority: vi.fn(() => Promise.resolve({ manifests: [{ backupFileName: "authority.shutdown.sqlite" }] })),
}));
vi.mock("../../../../src/backend/storage/maintenance/clean-shutdown-backups.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../src/backend/storage/maintenance/clean-shutdown-backups.js")>(),
  retainCleanShutdownBackups: vi.fn(),
}));
vi.mock("../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js")>(),
  createReadonlyAuthoritySnapshot: vi.fn((path: string) => ({ path, assertUnchanged: vi.fn(), dispose: vi.fn() })),
}));
async function initializedWorkspace() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "pending-backup-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  admission.release();
  return { workspace, lifetime, async close() {
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  } };
}
function waiting(busyAttempts: number, backendListening = false, backupPending = true) {
  const lock = {} as RuntimeLifetimeLock, calls = { acquire: 0, sleeps: [] as number[], waits: 0 };
  let now = 0;
  const wait = {
    acquire: (port: number) => { assert.equal(port, 3939); calls.acquire++; return calls.acquire > busyAttempts ? Promise.resolve(lock) : Promise.reject(new RuntimeAlreadyRunningError(undefined)); },
    backupPending: () => backupPending,
    backendListening: () => Promise.resolve(backendListening),
    sleep: (ms: number) => { calls.sleeps.push(ms); now += ms; return Promise.resolve(); },
    nowMs: () => now,
    onWait: () => { calls.waits++; },
  };
  return { lock, calls, wait };
}
it("waits for a finishing quit-time backup to release the lifetime lock, announcing the wait once", async () => {
  const f = waiting(3);
  assert.equal(await acquireLifetimeLockAfterShutdownBackup(3939, f.wait), f.lock);
  assert.deepEqual(f.calls, { acquire: 4, sleeps: [1000, 1000, 1000], waits: 1 });
});
it("does not wait when the lock is free", async () => {
  const f = waiting(0);
  assert.equal(await acquireLifetimeLockAfterShutdownBackup(3939, f.wait), f.lock);
  assert.deepEqual(f.calls, { acquire: 1, sleeps: [], waits: 0 });
});
it("refuses at once while a dashboard is serving", async () => {
  const f = waiting(Infinity, true);
  await assert.rejects(acquireLifetimeLockAfterShutdownBackup(3939, f.wait), RuntimeAlreadyRunningError);
  assert.deepEqual(f.calls, { acquire: 1, sleeps: [], waits: 0 });
});

it("refuses another lock holder at once when no quit-time backup is pending", async () => {
  const f = waiting(Infinity, false, false);
  await assert.rejects(acquireLifetimeLockAfterShutdownBackup(3939, f.wait), RuntimeAlreadyRunningError);
  assert.deepEqual(f.calls, { acquire: 1, sleeps: [], waits: 0 });
});

it("refuses once the pending quit-time backup is gone but the lock stays held", async () => {
  const f = waiting(Infinity);
  let checks = 0;
  await assert.rejects(acquireLifetimeLockAfterShutdownBackup(3939, { ...f.wait, backupPending: () => ++checks < 3 }), RuntimeAlreadyRunningError);
  assert.deepEqual(f.calls, { acquire: 4, sleeps: [1000, 1000], waits: 1 });
});

it("takes the real lifetime lock when an observed finisher settles after a failed bind", async () => {
  const fixture = await initializedWorkspace(), port = fixture.lifetime.port;
  const f = waiting(0);
  let binds = 0, acquired: RuntimeLifetimeLock | undefined;
  try {
    writePendingShutdownBackup(fixture.workspace, ["00000000-0000-4000-8000-000000000001"]);
    acquired = await acquireLifetimeLockAfterShutdownBackup(port, { ...f.wait,
      backupPending: () => shutdownBackupPendingBeforeLock(fixture.workspace),
      acquire: async target => {
        binds++;
        try { return await RuntimeLifetimeLock.acquire(target); }
        catch (error) {
          if (binds === 2 && error instanceof RuntimeAlreadyRunningError) {
            removePendingShutdownBackup(fixture.workspace);
            await fixture.lifetime.close();
          }
          throw error;
        }
      } });
    acquired.assertHeld();
    assert.equal(binds, 3);
    assert.deepEqual(f.calls.sleeps, [1000]);
  } finally {
    await acquired?.close();
    await fixture.close();
  }
});
it("refuses once the wait limit passes", async () => {
  const f = waiting(Infinity);
  await assert.rejects(acquireLifetimeLockAfterShutdownBackup(3939, f.wait), RuntimeAlreadyRunningError);
  assert.equal(f.calls.sleeps.reduce((sum, ms) => sum + ms, 0), SHUTDOWN_BACKUP_WAIT_MS);
});

it("passes any other lock failure through without waiting", async () => {
  const f = waiting(0), failure = new Error("listen failed");
  await assert.rejects(acquireLifetimeLockAfterShutdownBackup(3939, { ...f.wait, acquire: () => Promise.reject(failure) }), error => error === failure);
  assert.deepEqual(f.calls.sleeps, []);
});

const A = "00000000-0000-4000-8000-000000000001", B = "00000000-0000-4000-8000-000000000002";

function pending(record: string[] | undefined, backupError?: Error, removeError?: Error) {
  const calls = { backed: [] as string[][], removed: 0, kept: [] as string[][], warned: [] as unknown[] };
  const deps = {
    read: () => record === undefined ? undefined : new Set(record),
    backup: (people: ReadonlySet<string>) => { calls.backed.push([...people]); return backupError === undefined ? Promise.resolve(people) : Promise.reject(backupError); },
    remove: () => { if (removeError !== undefined) throw removeError; calls.removed++; },
    write: (people: readonly string[]) => { calls.kept.push([...people]); },
  };
  return { calls, deps, warn: (error: unknown) => { calls.warned.push(error); } };
}

it("round-trips, removes and refuses a malformed pending shutdown-backup record", async () => {
  const fixture = await initializedWorkspace();
  const { workspace } = fixture;
  try {
    assert.equal(readPendingShutdownBackup(workspace), undefined); assert.equal(hasPendingShutdownBackup(workspace), false);
    const controlFiles = readdirSync(join(workspace, ".tracker", "control"));
    const dataFiles = readdirSync(join(workspace, rebuildRuntimeIsolation.stateRoot));
    writePendingShutdownBackup(workspace, [A, B]);
    assert.deepEqual([...readPendingShutdownBackup(workspace) ?? []], [A, B]); assert.equal(hasPendingShutdownBackup(workspace), true);
    addPendingShutdownBackup(workspace, [A], true);
    assert.equal(hasPendingShutdownBackup(workspace), true);
    removePendingShutdownBackup(workspace);
    addPendingShutdownBackup(workspace, [A], true);
    assert.deepEqual([...readPendingShutdownBackup(workspace) ?? []], [A]);
    assert.equal(hasPendingShutdownBackup(workspace), false);
    addPendingShutdownBackup(workspace, [B]);
    assert.deepEqual([...readPendingShutdownBackup(workspace) ?? []], [A, B]);
    assert.equal(hasPendingShutdownBackup(workspace), true);
    const control = join(workspace, ".tracker", "control");
    const file = join(control, "shutdown-backup.pending.json");
    removePendingShutdownBackup(workspace);
    assert.equal(existsSync(file), false); assert.equal(hasPendingShutdownBackup(workspace), false);
    assert.deepEqual(readdirSync(control), controlFiles);
    assert.deepEqual(readdirSync(join(workspace, rebuildRuntimeIsolation.stateRoot)), dataFiles);
    assert.equal(existsSync(join(workspace, rebuildRuntimeIsolation.stateRoot, "shutdown-backup.pending.json")), false);
    writeFileSync(file, '{"people":["not-a-uuid"]}', { mode: 0o600 });
    assert.throws(() => readPendingShutdownBackup(workspace));
    assert.throws(() => hasPendingShutdownBackup(workspace));
    writeFileSync(file, '{"people":[]}');
    assert.throws(() => readPendingShutdownBackup(workspace));
    assert.throws(() => hasPendingShutdownBackup(workspace));
  } finally { await fixture.close(); }
});

it.each([
  '{', '{"people":[]}', '{"people":["not-a-uuid"]}',
  '{"people":["00000000-0000-4000-8000-000000000001"],"stopping":false}',
  '{"people":["00000000-0000-4000-8000-000000000001"],"extra":true}',
])("retains and refuses invalid current pending payload %s", async bytes => {
  const fixture = await initializedWorkspace();
  const file = join(fixture.workspace, ".tracker", "control", "shutdown-backup.pending.json");
  try {
    writeFileSync(file, bytes, { mode: 0o600 });
    assert.throws(() => readPendingShutdownBackup(fixture.workspace));
    assert.throws(() => hasPendingShutdownBackup(fixture.workspace));
    assert.equal(readFileSync(file, "utf8"), bytes);
  } finally { await fixture.close(); }
});

it("a starting dashboard completes the pending backup once with the record people and removes the record", async () => {
  const f = pending([A, B]);
  await completePendingShutdownBackup({ ...f.deps, warn: f.warn });
  assert.deepEqual(f.calls, { backed: [[A, B]], removed: 1, kept: [], warned: [] });
});

it("replays a held READY saved person's pending backup once the profile becomes eligible", async () => {
  const fixture = await initializedWorkspace();
  const { workspace, lifetime } = fixture;
  try {
    writePendingShutdownBackup(workspace, [A, B]);
    vi.mocked(storeOwner).mockClear(); vi.mocked(inspectStoppedStore).mockClear();
    const admitted: string[] = [], warned: unknown[] = [];
    let held = true;
    const stateRoot = join(workspace, rebuildRuntimeIsolation.stateRoot);
    const machine = {
      stateRoot,
      machine: { maintenanceOperation: () => ({ consume() {} }) },
      readProfileRegistry: () => ({ profiles: [A, B].map(profileId => ({ profileId, lifecycle: "ready", credentialState: "saved" })) }),
      profiles: { admitStoppedProfileBackup: (profileId: string) => {
        admitted.push(profileId);
        return {
          stateRoot: join(stateRoot, "profiles", profileId),
          upgrade: { assertStoppedAuthorityBackup: vi.fn() },
          checks: { assertReadOnlyAuthorityDatabase: vi.fn() },
        };
      } },
    };
    const leases = vi.spyOn(AuthorityDatabase.stopped, "readProfileSessionLeases").mockReturnValue({ duoLeases: [], exclusiveSessionLeases: [] });
    const fullInventory = vi.spyOn(stoppedInventory, "stoppedReadProfileMaintenanceInventory");
    const takenReceipts = vi.spyOn(AuthorityDatabase.stopped, "takeShutdownEvidencePlan").mockReturnValue(undefined);
    const issuedReceipts = vi.spyOn(AuthorityDatabase.stopped, "issueShutdownStartupReceipt").mockReturnValue(undefined);
    const { backupRegisteredPeopleAtCleanShutdown } = createShutdownBackupLaunch({
      withStoppedMachineStorage: (_workspace, _lifetime, work) => {
        // @ts-expect-error The unit test substitutes stopped storage and native backup verification.
        return work(machine, []);
      },
      isStartupProfileHeld: (_lifetime, profileId) => held && profileId === A,
      profileBrowserClosure: { workerDirectory: () => assert.fail("unexpected browser lookup"), probeClosed: () => assert.fail("unexpected browser probe") },
      startupBuild: () => "b".repeat(64),
    });
    const replay = (only?: ReadonlySet<string>) => completePendingShutdownBackup({
      read: () => readPendingShutdownBackup(workspace),
      backup: people => backupRegisteredPeopleAtCleanShutdown(workspace, lifetime, undefined, people),
      remove: () => { removePendingShutdownBackup(workspace); },
      write: people => { writePendingShutdownBackup(workspace, people); },
      only,
      warn: error => { warned.push(error); },
    });

    await replay();
    assert.deepEqual(readPendingShutdownBackup(workspace), new Set([A]));
    assert.deepEqual(admitted, [B]);
    assert.deepEqual(warned, []);

    await replay(new Set([A]));
    assert.deepEqual(readPendingShutdownBackup(workspace), new Set([A]));
    assert.deepEqual(admitted, [B]);

    held = false;
    vi.mocked(retainCleanShutdownBackups).mockRejectedValueOnce(new Error("backup verification failed"));
    await replay();
    assert.deepEqual(readPendingShutdownBackup(workspace), new Set([A]));
    assert.equal(warned.length, 1);

    await replay();
    assert.equal(readPendingShutdownBackup(workspace), undefined);
    assert.deepEqual(admitted, [B, A, A]);
    assert.equal(warned.length, 1);
    assert.deepEqual(takenReceipts.mock.calls.map(([, profileId]) => profileId), [B, A, A]);
    assert.deepEqual(issuedReceipts.mock.calls.map(([, profileId]) => profileId), [B, A]);
    assert.deepEqual(vi.mocked(storeOwner).mock.calls.map(([, id]) => id), [B, A]);
    assert.deepEqual(vi.mocked(inspectStoppedStore).mock.calls, [[{ profileId: B }, "stop"], [{ profileId: A }, "stop"]]);
    assert.equal(leases.mock.calls.length, 6);
    assert.equal(fullInventory.mock.calls.length, 0);
  } finally {
    vi.restoreAllMocks();
    await fixture.close();
  }
});

function registryLaunch(readProfileRegistry: () => { profiles: { profileId: string; lifecycle: string; credentialState: string }[] }) {
  const machine = { machine: { maintenanceOperation: () => ({ consume() {} }) }, readProfileRegistry };
  const launch = createShutdownBackupLaunch({
    // @ts-expect-error The unit test substitutes stopped storage.
    withStoppedMachineStorage: (_workspace, _lifetime, work) => work(machine, []),
    isStartupProfileHeld: () => true,
    profileBrowserClosure: { workerDirectory: () => assert.fail("unexpected browser lookup"), probeClosed: () => assert.fail("unexpected browser probe") },
    startupBuild: () => "b".repeat(64),
  });
  // @ts-expect-error The unit test substitutes stopped storage.
  const note = (workspace: string, lifetime: RuntimeLifetimeLock) => { launch.noteShutdownBackup(workspace, machine, lifetime); };
  return { note, backup: launch.backupRegisteredPeopleAtCleanShutdown };
}

it.each(["start", "stop"])("drops only a deleted person from the pending backup at the next %s, never on an unreadable registry", async moment => {
  const fixture = await initializedWorkspace();
  const { workspace, lifetime } = fixture;
  try {
    writePendingShutdownBackup(workspace, [A, B]);
    let people: string[] | undefined;
    const { note, backup } = registryLaunch(() => {
      if (people === undefined) throw new Error("registry-unreadable");
      return { profiles: people.map(profileId => ({ profileId, lifecycle: "ready", credentialState: "saved" })) };
    });
    const settle = () => moment === "stop" ? Promise.resolve().then(() => { note(workspace, lifetime); }) : completePendingShutdownBackup({
      read: () => readPendingShutdownBackup(workspace), backup: due => backup(workspace, lifetime, undefined, due),
      remove: () => { removePendingShutdownBackup(workspace); }, write: remaining => { writePendingShutdownBackup(workspace, remaining); },
    });
    await assert.rejects(settle());
    assert.deepEqual(readPendingShutdownBackup(workspace), new Set([A, B]));
    people = [B];
    await settle();
    assert.deepEqual(readPendingShutdownBackup(workspace), new Set([B]));
    people = [];
    await settle();
    assert.equal(readPendingShutdownBackup(workspace), undefined);
  } finally {
    await fixture.close();
  }
});

it("a failed completion at start keeps the record, warns and does not throw", async () => {
  const failure = new Error("boom"), f = pending([A], failure);
  await completePendingShutdownBackup({ ...f.deps, warn: f.warn });
  assert.deepEqual(f.calls, { backed: [[A]], removed: 0, kept: [], warned: [failure] });
});

it("the finisher without a record takes no backup", async () => {
  const f = pending(undefined);
  await completePendingShutdownBackup({ ...f.deps, only: new Set([A]) });
  assert.deepEqual(f.calls, { backed: [], removed: 0, kept: [], warned: [] });
});

it("the finisher backs up argv people in the record and keeps everyone else recorded; a failure keeps it and propagates", async () => {
  const f = pending([A, B]);
  await completePendingShutdownBackup({ ...f.deps, only: new Set([B]) });
  assert.deepEqual(f.calls, { backed: [[B]], removed: 0, kept: [[A]], warned: [] });
  const all = pending([A, B]);
  await completePendingShutdownBackup({ ...all.deps, only: new Set([A, B]) });
  assert.deepEqual(all.calls, { backed: [[A, B]], removed: 1, kept: [], warned: [] });
  const failure = new Error("boom"), g = pending([A], failure);
  await assert.rejects(completePendingShutdownBackup({ ...g.deps, only: new Set([A]) }), failure);
  assert.deepEqual(g.calls, { backed: [[A]], removed: 0, kept: [], warned: [] });
  const h = pending([A]);
  await completePendingShutdownBackup({ ...h.deps, only: new Set([B]) });
  assert.deepEqual(h.calls, { backed: [], removed: 0, kept: [], warned: [] });
});

it("a delayed finisher after a later quit leaves the later quit's people recorded", async () => {
  const fixture = await initializedWorkspace();
  const { workspace } = fixture;
  try {
    writePendingShutdownBackup(workspace, [A]);
    addPendingShutdownBackup(workspace, [B]);
    const backed: string[][] = [];
    await completePendingShutdownBackup({ read: () => readPendingShutdownBackup(workspace), only: new Set([A]),
      backup: people => { backed.push([...people]); return Promise.resolve(people); },
      remove: () => { removePendingShutdownBackup(workspace); }, write: people => { writePendingShutdownBackup(workspace, people); } });
    assert.deepEqual(backed, [[A]]);
    assert.deepEqual([...readPendingShutdownBackup(workspace) ?? []], [B]);
  } finally { await fixture.close(); }
});

it("a starting dashboard never swallows an unproved source closure from the backup or the record", async () => {
  const closure = new AuthoritySourceClosureUnprovedError([new Error("close failed")]);
  const f = pending([A], closure);
  await assert.rejects(completePendingShutdownBackup({ ...f.deps, warn: f.warn }), closure);
  assert.deepEqual(f.calls, { backed: [[A]], removed: 0, kept: [], warned: [] });
  const g = pending([A], undefined, closure);
  await assert.rejects(completePendingShutdownBackup({ ...g.deps, warn: g.warn }), closure);
  assert.deepEqual(g.calls.warned, []);
});

it.each(["directory", "dangling link", "invalid parent"])("refuses pending backup evidence with a %s", async problem => {
  const fixture = await initializedWorkspace();
  const { workspace } = fixture;
  const root = join(workspace, ".tracker", "control");
  const file = join(root, "shutdown-backup.pending.json");
  try {
    if (problem === "directory") mkdirSync(file);
    else if (problem === "dangling link") symlinkSync(join(root, "missing"), file);
    else {
      rmSync(root, { recursive: true });
      writeFileSync(root, "invalid parent");
    }
    assert.throws(() => readPendingShutdownBackup(workspace));
    assert.throws(() => hasPendingShutdownBackup(workspace));
  } finally { await fixture.close(); }
});

it("propagates denied pending backup inspection", async () => {
  const fixture = await initializedWorkspace();
  const { workspace } = fixture;
  const failure = Object.assign(new Error("Pending backup inspection denied"), { code: "EACCES" });
  writePendingShutdownBackup(workspace, [A]);
  const inspect = vi.spyOn(fs, "lstatSync").mockImplementation(() => { throw failure; });
  try {
    assert.throws(() => readPendingShutdownBackup(workspace), error => error === failure);
    assert.throws(() => hasPendingShutdownBackup(workspace), error => error === failure);
  } finally {
    inspect.mockRestore();
    await fixture.close();
  }
});
