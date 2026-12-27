import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { StorageMaintenanceCustodyUnavailableError } from "../../../../src/backend/storage/maintenance/custody-availability.js";
import { createPrivateDirectory, writePrivateStage } from "../../../../src/backend/storage/private-path.js";
import type { WindowsProfileCopy } from "../../../support/helpers/windows-profile-template.js";

export async function checkWindowsControlIntent(openProfile: (held: RuntimeLifetimeLock) => Promise<WindowsProfileCopy>,
  snapshot: (root: string) => Record<string, string>) {
  await using resources = new AsyncDisposableStack();
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  resources.defer(() => lifetime.close());
  await using f = await openProfile(lifetime);
  await f.closeController();
  const { workspace } = f;
  const acquire = () => RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime);
  const current = acquire();
  try {
    const before = snapshot(workspace);
    const operation = current.machine.maintenanceOperation();
    operation.consume();
    const upgrade = current.machine.beginStoppedMachineControlUpgrade(operation);
    try {
      assert.deepEqual(await upgrade.run(false), { state: "current", runtimeAccess: "unchanged", profileCount: 1 });
    } finally { upgrade.release(); }
    assert.deepEqual(snapshot(workspace), before);
  } finally { current.release(); }

  const control = join(workspace, ".tracker", "control"), archives = join(control, "profile-control-upgrades");
  const intent = join(control, "profile-control-upgrade.json"), operationId = randomUUID();
  const stage = join(archives, `${operationId}.browser.stage`);
  const pending = acquire();
  try {
    const operation = pending.machine.maintenanceOperation();
    operation.consume();
    createPrivateDirectory(archives, { recursive: true, mode: 0o700 });
    writePrivateStage(stage, Buffer.from("pending browser roots"));
    writePrivateStage(intent, Buffer.from(JSON.stringify({ operationId, phase: "publishing" })));
    const before = snapshot(workspace);
    assert.throws(() => pending.machine.beginStoppedMachineControlUpgrade(operation), error =>
      error instanceof StorageMaintenanceCustodyUnavailableError && error.code === "STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE" && error.operation === "schema-upgrade");
    assert.deepEqual(snapshot(workspace), before);
    assert.equal(existsSync(join(archives, `${operationId}.receipt.json`)), false);
  } finally { pending.release(); }
  const next = lifetime.beginOfflineMaintenance(workspace);
  try {
    const release = lifetime.retainExclusiveAdmission(workspace, next);
    try { next.assertAvailable(); } finally { release(); }
  } finally { next.release(); }
  unlinkSync(intent);
  unlinkSync(stage);
  const reopened = acquire();
  try { reopened.assertLive(); } finally { reopened.release(); }
}
