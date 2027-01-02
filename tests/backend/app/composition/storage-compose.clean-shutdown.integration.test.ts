import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import type { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import nativeFs, { existsSync,mkdirSync,readFileSync,readdirSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, vi } from "vitest";
import { composeDashboardApplication } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { withStoppedMachineStorage } from "../../../../src/backend/app/composition/storage-compose.js";
import { backupRegisteredPeopleAtCleanShutdown, dashboardShutdownBackup, detachedShutdownBackup } from "../../../../src/backend/app/composition/shutdown-backup.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { RUNTIME_PROFILE_ENV } from "../../../../src/models/config/secrets.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import * as handles from "../../../../src/backend/storage/windows-backup-handles.js";
import { StorageMaintenanceCustodyUnavailableError } from "../../../../src/backend/storage/maintenance/custody-availability.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { readPendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { AuthorityBackupService, backupLogPaths, verifyBackupManifestAtPath, verifyStoppedBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { createBoundProfileFixture, boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";

const windows = process.platform === "win32";

it("keeps three verified shutdown backups for a signed-out person and preserves the pre-upgrade backup", async () => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  const profileId = f.admission.profileBinding.profileId;
  const directory = join(f.stateRoot, "backups", "authority"), credentialsPath = join(f.stateRoot, "credentials", "protected.json");
  const files = join(f.stateRoot, "files"), retainedFile = join(files, "retained-output.txt");
  mkdirSync(files, { mode: 0o700 }); writeFileSync(retainedFile, "synthetic retained workflow output", { mode: 0o600 });
  const retainedBytes = readFileSync(retainedFile);
  const database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "shutdown-retention-fixture" },
    { clock, credentials: boundProfileCredentials(f.admission) });
  try {
    const service = new AuthorityBackupService(f.admission, database.backup, { directory }, clock);
    const migration = () => service.request({ trigger: "schema-migration", requiredGeneration: database.getMeta().authorityGeneration });
    if (windows) assert.throws(migration, StorageMaintenanceCustodyUnavailableError);
    const protectedBackup = windows ? undefined : await migration();
    database.close(); const source = readFileSync(f.path), credentials = readFileSync(credentialsPath);
    const manifest = protectedBackup?.manifests[0];
    if (!windows) assert.ok(manifest);
    const protectedPath = manifest && join(directory, manifest.backupFileName);
    const originalBackup = protectedPath && readFileSync(protectedPath);
    const originalManifest = protectedPath && readFileSync(protectedPath + ".manifest.json");
    createProfileRegistry(f.machine).advanceSession(null);
    f.admission.release(); f.machine.release();
    for (let index = 0; index < 5; index++) { clock.advanceWall(1000); await backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock); }
    const names = readdirSync(directory).filter(name => name.endsWith(".manifest.json"));
    assert.equal(names.length, windows ? 3 : 4);
    assert.equal(names.filter(name => name.endsWith(".shutdown.sqlite.manifest.json")).length, 3);
    assert.deepEqual(readdirSync(directory).sort(), names.flatMap(manifest => {
      const name = manifest.slice(0, -".manifest.json".length);
      return [manifest, name, ...backupLogPaths(name)];
    }).sort());
    if (!windows) {
      assert.ok(protectedPath);
      assert.deepEqual(readFileSync(protectedPath), originalBackup);
      assert.deepEqual(readFileSync(protectedPath + ".manifest.json"), originalManifest);
    }
    assert.deepEqual(readFileSync(f.path), source); assert.deepEqual(readFileSync(credentialsPath), credentials);
    assert.deepEqual(readFileSync(retainedFile), retainedBytes);
    if (windows) {
      await withStoppedMachineStorage(f.workspace, f.lifetime, async (machine, owned) => {
        const owner = machine.profiles.admitStoppedProfileRepair(profileId, machine.machine.maintenanceOperation());
        owned.push(owner);
        for (const name of names) assert.equal(verifyStoppedBackupManifestAtPath(owner, join(directory, name)).manifest.profileId, profileId);
      });
      return;
    }
    const machine = (await import("../../../../src/backend/storage/admission/admission.js")).RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, f.lifetime);
    const owner = machine.profiles.admitStoppedProfileRepair(profileId, machine.machine.maintenanceOperation());
    try { for (const name of names) await verifyBackupManifestAtPath(owner, join(directory, name)); }
    finally { owner.release(); machine.release(); }
  } finally { database.close(); await f.close(); }
});

for (const failed of [false, true]) it(`owns one backup through actual application stop (backup failure: ${failed})`, async () => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  const database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "shutdown-stop-fixture" }, { clock });
  const generation = database.getMeta().authorityGeneration, { profileId } = f.admission.profileBinding;
  database.close();
  const application = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation,
    repoRoot: process.cwd(), backendPortOverride: 0, frontendPortOverride: 0, env: {}, clock, preflightRunnerFactory: healthyRuntimePreflightRunners });
  const request = vi.spyOn(AuthorityBackupService.prototype, "request");
  if (failed) request.mockRejectedValue(new Error("synthetic automatic backup failure"));
  try {
    if (failed) {
      const before = readFileSync(f.path);
      await assert.rejects(application.stop(), error => error instanceof AggregateError && error.errors.length > 0); f.lifetime.assertHeld();
      assert.deepEqual(readFileSync(f.path), before); await assert.rejects(application.stop());
    } else { await application.stop(); await application.stop(); }
    assert.equal(request.mock.calls.length, 1);
    assert.deepEqual(readPendingShutdownBackup(f.workspace), failed ? new Set([profileId]) : undefined);
    assert.deepEqual(request.mock.calls[0]?.[0], { trigger: "graceful-drain", requiredGeneration: generation });
  } finally { request.mockRestore(); await f.close(); }
});

it("finishes an interrupted shutdown backup retirement at the next startup before complete backup inventory", async () => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  const directory = join(f.stateRoot, "backups", "authority"), source = readFileSync(f.path);
  f.admission.release(); f.machine.release();
  try {
    for (let index = 0; index < 3; index++) { clock.advanceWall(1000); await backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock); }
    const native = windows ? handles.loadCustodyNative() : undefined;
    const unlink = nativeFs.unlinkSync.bind(nativeFs);
    let interrupted = false;
    const interrupt = (path: nativeFs.PathLike) => {
      if (!interrupted && String(path).endsWith(".manifest.json.retiring")) { interrupted = true; throw new Error("native fixture retirement interruption"); }
    };
    const fault = native ? vi.spyOn(handles, "loadCustodyNative").mockReturnValue({
      ...native,
      removeBackup(path, identity, folder) {
        interrupt(path);
        native.removeBackup(path, identity, folder);
      },
    }) : vi.spyOn(nativeFs, "unlinkSync").mockImplementation(path => {
      interrupt(path);
      unlink(path);
    });
    syncBuiltinESMExports();
    try {
      clock.advanceWall(1000);
      await assert.rejects(backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock));
      assert.equal(interrupted, true); assert.equal(readdirSync(directory).filter(name => name.endsWith(".retiring")).length, 1);
    } finally { fault.mockRestore(); syncBuiltinESMExports(); }
    await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
    assert.equal(readdirSync(directory).filter(name => name.endsWith(".retiring")).length, 0);
    assert.equal(readdirSync(directory).filter(name => name.endsWith(".manifest.json")).length, 3);
    assert.deepEqual(readFileSync(f.path), source);
    f.lifetime.assertHeld();
  } finally { await f.close(); }
});

const shutdownManifestCount = (directory: string) => existsSync(directory)
  ? readdirSync(directory).filter(name => name.endsWith(".shutdown.sqlite.manifest.json")).length : 0;

it.each(["development", "staging", "production"] as const)("finishes a Windows %s backup before dashboard stop resolves", async profile => {
  const f = await createBoundProfileFixture();
  const profileId = f.admission.profileBinding.profileId;
  const directory = join(f.stateRoot, "backups", "authority");
  try {
    const application = await composeDashboardApplication({
      lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation, repoRoot: process.cwd(),
      backendPortOverride: 0, frontendPortOverride: 0, env: { [RUNTIME_PROFILE_ENV]: profile }, preflightRunnerFactory: healthyRuntimePreflightRunners,
      ...dashboardShutdownBackup("win32", {
        command: "no-detached-finisher", prefixArgs: [], environment: { [RUNTIME_PROFILE_ENV]: profile }, cwd: f.workspace,
      }),
    });
    const stopping = application.stop();
    assert.deepEqual(readPendingShutdownBackup(f.workspace), new Set([profileId]));
    await stopping;
    assert.equal(readPendingShutdownBackup(f.workspace), undefined);
    assert.equal(shutdownManifestCount(directory), 1);
    const manifest = readdirSync(directory).find(name => name.endsWith(".shutdown.sqlite.manifest.json"));
    assert.ok(manifest);
    if (windows) {
      await withStoppedMachineStorage(f.workspace, f.lifetime, async (machine, owned) => {
        const owner = machine.profiles.admitStoppedProfileRepair(profileId, machine.machine.maintenanceOperation());
        owned.push(owner);
        assert.equal(verifyStoppedBackupManifestAtPath(owner, join(directory, manifest)).manifest.profileId, profileId);
      });
      return;
    }
    const machine = (await import("../../../../src/backend/storage/admission/admission.js")).RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, f.lifetime);
    try {
      const owner = machine.profiles.admitStoppedProfileRepair(profileId, machine.machine.maintenanceOperation());
      try { await verifyBackupManifestAtPath(owner, join(directory, manifest)); }
      finally { owner.release(); }
    } finally { machine.release(); }
  } finally { await f.close(); }
});

it("hands the quit-time backup of a stopping dashboard to one detached finisher and takes none itself", async () => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  const profileId = f.admission.profileBinding.profileId, directory = join(f.stateRoot, "backups", "authority");
  const spawned: { command: string; args: readonly string[]; options: unknown; unref: number }[] = [];
  const spawnStub = ((command: string, args: readonly string[], options: unknown) => {
    const record = { command, args, options, unref: 0 }; spawned.push(record);
    const child = Object.assign(new EventEmitter(), { unref: () => { record.unref++; } });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  }) as unknown as typeof spawn;
  const launch = { command: "/synthetic/node", prefixArgs: ["bootstrap.ts", "cli"], environment: { PATH: "/usr/bin" }, cwd: "/synthetic/repo" };
  const application = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation,
    repoRoot: process.cwd(), backendPortOverride: 0, frontendPortOverride: 0, env: {}, clock, preflightRunnerFactory: healthyRuntimePreflightRunners,
    shutdownBackup: detachedShutdownBackup(launch, spawnStub) });
  const request = vi.spyOn(AuthorityBackupService.prototype, "request");
  try {
    await application.stop();
    assert.equal(request.mock.calls.length, 0);
    assert.deepEqual(spawned.map(value => ({ command: value.command, args: value.args, unref: value.unref })),
      [{ command: "/synthetic/node", args: ["bootstrap.ts", "cli", "storage", "finish-shutdown-backup", f.workspace, profileId], unref: 1 }]);
    // oxlint-disable-next-line no-unsafe-optional-chaining -- Missing spawn options must fail this assertion.
    assert.equal((spawned[0]?.options as { detached?: boolean }).detached, true);
    assert.equal(shutdownManifestCount(directory), 0);
  } finally { request.mockRestore(); await f.close(); }
});

it("backs up only the people handed to the finisher", async () => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  const profileId = f.admission.profileBinding.profileId, directory = join(f.stateRoot, "backups", "authority");
  f.admission.release(); f.machine.release();
  try {
    clock.advanceWall(1000); await backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock, new Set([randomUUID()]));
    assert.equal(shutdownManifestCount(directory), 0);
    clock.advanceWall(1000); await backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock, new Set([profileId]));
    assert.equal(shutdownManifestCount(directory), 1);
  } finally { await f.close(); }
});
