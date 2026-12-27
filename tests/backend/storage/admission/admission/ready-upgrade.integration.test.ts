import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { profileBrowserClosure } from "../../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { stoppedUpgradeInspection } from "../../../../../src/backend/storage/sqlite/authority-database/stopped-upgrade-inspection.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { hostFacts, readyBoundEight } from "../../../../support/helpers/storage/ready-bound-upgrade.js";

it("keeps a ready upgrade owner revoked when a mismatched source check lands right after the final inspection", async () => {
  const fixture = await readyBoundEight(), operation = fixture.acquireRestore();
  const inspect = stoppedUpgradeInspection.inspectStoppedUpgrade.bind(stoppedUpgradeInspection);
  let fingerprint: string | undefined;
  const final = vi.spyOn(stoppedUpgradeInspection, "inspectStoppedUpgrade").mockImplementation(options => {
    const result = inspect(options);
    const { admission, path, snapshotLifetime } = options;
    if (snapshotLifetime === undefined) {
      fingerprint = result.authorityContentFingerprint;
      queueMicrotask(() => assert.throws(() => admission.upgrade.assertAuthorityBackupSource(path, "mismatched"), /profile-stopped-upgrade-source-changed/u));
    }
    return result;
  });
  try {
    const owner = await fixture.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure, profileId: fixture.claim, restore: operation, clock: systemClock, hostFacts });
    try {
      assert.ok(fingerprint);
      const qualified = fingerprint;
      assert.throws(() => owner.upgrade.assertAuthorityBackupSource(fixture.path, qualified), /profile-stopped-upgrade-source-changed/u);
    } finally { owner.release(); }
  } finally {
    final.mockRestore();
    operation.release();
    await fixture.close();
  }
});

it("checks machine liveness after the offline-maintenance checks and before the first source database read", async () => {
  const fixture = await readyBoundEight(), operation = fixture.acquireRestore();
  const live = vi.spyOn(RuntimeLifetimeLock.prototype, "assertExclusiveWorkspace");
  const offline = vi.spyOn(RuntimeLifetimeLock.prototype, "assertOfflineMaintenance");
  const sql = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    const owner = await fixture.machine.upgrade.forStartupProfileUpgrade({ browserClosure: profileBrowserClosure, profileId: fixture.claim, restore: operation, clock: systemClock, hostFacts });
    owner.release();
    const firstOffline = Math.min(...offline.mock.invocationCallOrder);
    const firstRead = sql.mock.invocationCallOrder.find(order => order > firstOffline);
    assert.ok(firstRead !== undefined);
    const lastOffline = Math.max(...offline.mock.invocationCallOrder.filter(order => order < firstRead));
    assert.ok(Number.isFinite(lastOffline));
    assert.ok(live.mock.invocationCallOrder.some(order => order > lastOffline && order < firstRead));
  } finally {
    live.mockRestore();
    offline.mockRestore();
    sql.mockRestore();
    operation.release();
    await fixture.close();
  }
});
