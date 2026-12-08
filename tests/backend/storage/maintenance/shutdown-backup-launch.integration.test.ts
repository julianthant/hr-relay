import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { withStoppedMachineStorage } from "../../../../src/backend/app/composition/storage-compose.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { AutomaticShutdownBackupError, createShutdownBackupLaunch } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { verifyStoppedBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

const shutdownBackupAfterProbe = (probeClosed: typeof profileBrowserClosure.probeClosed) => createShutdownBackupLaunch({
  withStoppedMachineStorage,
  isStartupProfileHeld: () => false,
  profileBrowserClosure: { ...profileBrowserClosure, probeClosed },
}).backupRegisteredPeopleAtCleanShutdown;

it("validates the stopped source once and independently verifies the written shutdown backup", async () => {
  const fixture = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  const profileId = fixture.admission.profileBinding.profileId;
  const directory = join(fixture.stateRoot, "backups", "authority");
  fixture.admission.release();
  fixture.machine.release();
  const sql = vi.spyOn(DatabaseSync.prototype, "prepare");
  const fullInspections = () => sql.mock.calls.filter(([query]) => query === "PRAGMA quick_check(1)").length;
  let sourceInspections: number | undefined;
  const backup = shutdownBackupAfterProbe((...args) => {
    sourceInspections = fullInspections();
    return profileBrowserClosure.probeClosed(...args);
  });
  try {
    assert.deepEqual(await backup(fixture.workspace, fixture.lifetime, clock), new Set([profileId]));
    const inspections = fullInspections();
    const name = readdirSync(directory).find(value => value.endsWith(".shutdown.sqlite.manifest.json"));
    assert.ok(name);
    await withStoppedMachineStorage(fixture.workspace, fixture.lifetime, (machine, owned) => {
      const owner = machine.profiles.admitStoppedProfileRepair(profileId, machine.machine.maintenanceOperation());
      owned.push(owner);
      const { manifest } = verifyStoppedBackupManifestAtPath(owner, join(directory, name));
      assert.equal(manifest.profileId, profileId);
      return Promise.resolve();
    });
    assert.deepEqual([sourceInspections, inspections], [1, 2], "check the source once before probing browsers and the written copy once");
  } finally {
    sql.mockRestore();
    await fixture.close();
  }
});

type Fixture = Awaited<ReturnType<typeof createBoundProfileFixture>>;
type ProbeOwner = Parameters<typeof profileBrowserClosure.probeClosed>[4];

const changes: { custody: string; refusal: string; change: (fixture: Fixture, owner: ProbeOwner) => void }[] = [
  { custody: "source file identity", refusal: "authority-readonly-source-changed", change(fixture) {
    const replacement = fixture.path + ".replacement";
    copyFileSync(fixture.path, replacement);
    renameSync(replacement, fixture.path);
  } },
  { custody: "browser profile set", refusal: "STORAGE_BACKUP_CLOSURE_UNPROVED", change(fixture) {
    mkdirSync(join(fixture.stateRoot, "browsers", "w99", "ucpath"), { recursive: true, mode: 0o700 });
  } },
  { custody: "held maintenance operation", refusal: "RUNTIME_OFFLINE_OPERATION_UNAVAILABLE", change(_fixture, owner) {
    assert.ok("assertLive" in owner);
    owner.machine.maintenanceOperation().release();
  } },
];

it.each(changes)("refuses to publish a shutdown backup after a change to the $custody", async ({ change, refusal }) => {
  const fixture = await createBoundProfileFixture();
  fixture.admission.release();
  fixture.machine.release();
  const backup = shutdownBackupAfterProbe(async (...args) => {
    await profileBrowserClosure.probeClosed(...args);
    change(fixture, args[4]);
  });
  try {
    await assert.rejects(backup(fixture.workspace, fixture.lifetime), error => {
      assert.ok(error instanceof AutomaticShutdownBackupError);
      assert.ok(error.cause instanceof Error);
      assert.equal("code" in error.cause ? error.cause.code : error.cause.message, refusal);
      return true;
    });
    const directory = join(fixture.stateRoot, "backups", "authority");
    assert.ok(!existsSync(directory) || readdirSync(directory).every(name => !name.includes(".shutdown.sqlite")));
  } finally { await fixture.close(); }
});
