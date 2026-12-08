import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { withStoppedMachineStorage } from "../../../../src/backend/app/composition/storage-compose.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { createShutdownBackupLaunch } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { verifyStoppedBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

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
  const { backupRegisteredPeopleAtCleanShutdown } = createShutdownBackupLaunch({
    withStoppedMachineStorage,
    isStartupProfileHeld: () => false,
    profileBrowserClosure: {
      ...profileBrowserClosure,
      probeClosed: (...args) => {
        sourceInspections = fullInspections();
        return profileBrowserClosure.probeClosed(...args);
      },
    },
  });
  try {
    assert.deepEqual(await backupRegisteredPeopleAtCleanShutdown(fixture.workspace, fixture.lifetime, clock), new Set([profileId]));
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
