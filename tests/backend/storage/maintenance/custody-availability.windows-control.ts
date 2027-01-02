import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { StorageMaintenanceCustodyUnavailableError, type StorageMaintenanceOperation } from "../../../../src/backend/storage/maintenance/custody-availability.js";
import { createPrivateDirectory, writePrivateStage } from "../../../../src/backend/storage/private-path.js";
import type { WindowsProfileCopy } from "../../../support/helpers/windows-profile-template.js";

export function assertRefusal(error: unknown, operation: StorageMaintenanceOperation): boolean {
  assert.ok(error instanceof StorageMaintenanceCustodyUnavailableError);
  assert.equal(error.constructor, StorageMaintenanceCustodyUnavailableError);
  assert.equal(error.code, "STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE");
  assert.equal(error.operation, operation);
  return true;
}

export function workspaceSnapshot(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const visit = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name), stat = lstatSync(path), key = relative(root, path);
      if (stat.isSymbolicLink()) entries[key] = `symlink:${readlinkSync(path)}`;
      else if (stat.isDirectory()) {
        entries[key] = "directory";
        visit(path);
      } else entries[key] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  visit(root);
  return entries;
}

export function databaseFiles(root: string) {
  return readdirSync(root).filter(name => /^(state|timeline|dashboard)\.db(?:-|$)/u.test(name)).sort().map(name => {
    const path = join(root, name);
    const { dev, ino, size, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true });
    return { name, dev, ino, size, mtimeNs, ctimeNs, digest: createHash("sha256").update(readFileSync(path)).digest("hex") };
  });
}

function assertControlRefusal(begin: () => { release(): void }) {
  let unexpected: ReturnType<typeof begin> | undefined;
  try {
    assert.throws(() => { unexpected = begin(); }, error => assertRefusal(error, "schema-upgrade"));
  } finally { unexpected?.release(); }
}

export async function checkWindowsControlIntent(openProfile: (held: RuntimeLifetimeLock) => Promise<WindowsProfileCopy>) {
  await using resources = new AsyncDisposableStack();
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  resources.defer(() => lifetime.close());
  await using f = await openProfile(lifetime);
  await f.closeController();
  const { workspace } = f;
  const acquire = () => RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime);
  const current = acquire();
  try {
    const before = workspaceSnapshot(workspace);
    const operation = current.machine.maintenanceOperation();
    operation.consume();
    const upgrade = current.machine.beginStoppedMachineControlUpgrade(operation);
    try {
      assert.deepEqual(await upgrade.run(false), { state: "current", runtimeAccess: "unchanged", profileCount: 1 });
    } finally { upgrade.release(); }
    assert.deepEqual(workspaceSnapshot(workspace), before);
  } finally { current.release(); }

  const control = join(workspace, ".tracker", "control"), archives = join(control, "profile-control-upgrades");
  const intent = join(control, "profile-control-upgrade.json"), operationId = randomUUID();
  const stage = join(archives, `${operationId}.browser.stage`);
  const stray = acquire();
  try {
    const operation = stray.machine.maintenanceOperation();
    operation.consume();
    createPrivateDirectory(archives, { recursive: true, mode: 0o700 });
    writePrivateStage(stage, Buffer.from("synthetic browser roots"));
    writePrivateStage(intent, Buffer.from(JSON.stringify({ operationId })));
    const before = workspaceSnapshot(workspace);
    assertControlRefusal(() => stray.machine.beginStoppedMachineControlUpgrade(operation));
    assert.deepEqual(workspaceSnapshot(workspace), before);
    assert.equal(existsSync(join(archives, `${operationId}.receipt.json`)), false);
  } finally { stray.release(); }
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
