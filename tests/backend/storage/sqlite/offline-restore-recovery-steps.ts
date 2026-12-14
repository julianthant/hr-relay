import { fixtureFor, admissions, admissionFor } from "./storage-recovery-fixtures.js";
import { existsSync, readFileSync } from "node:fs";
import { OfflineMaintenanceOperationUnavailableError } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { type OfflineAuthorityRestoreService, OfflineRestoreFailure } from "../../../../src/backend/storage/sqlite/index.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";

export function processLockRoot(root: string): string { return join(fixtureFor(root).workspace, rebuildRuntimeIsolation.processLockRoot); }
export function renewAfterRestore(path: string): void {
  const profile = fixtureFor(path), old = profile.admission;
  const fresh = profile.renewAfterRestore();
  assert.throws(() => old.assertLive(), /profile-restore-context-expired|released admission/u);
  admissions.set(profile.stateRoot, fresh.admission);
}

export function inspectFencedAuthority(path: string) {
  assert.equal(existsSync(join(fixtureFor(path).workspace, ".tracker", "control", "journal.json")), true);
  assert.throws(() => admissionFor(path).assertProfileRuntime(), OfflineMaintenanceOperationUnavailableError);
  const copy = fixtureFor(path).machine.copies.verifiedReadOnlyCopy(path, createHash("sha256").update(readFileSync(path)).digest("hex"));
  try {
    const inspection = AuthorityDatabase.stopped.inspectExistingReadOnly(copy, path);
    assert.equal(inspection.schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
    return inspection;
  } finally { copy.release(); }
}

export function restoreOptions(root: string, authorityPath: string, suspects = join(root, "backups", "suspects")) {
  return {
    authorityPath,
    suspectDirectory: suspects,
    busyTimeoutMs: 100,
    processLockRoot: processLockRoot(root),
    };
}

export function maintenanceOperation(root: string) {
  return admissionFor(root).machine.acquireOfflineMaintenance();
}

export function replacedFailure(message: RegExp): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof OfflineRestoreFailure
    && error.authorityState === "replaced"
    && message.test(error.message);
}

export async function restoreFailure(restore: OfflineAuthorityRestoreService, manifestPath: string, root: string): Promise<unknown> {
  try { await restore.restore({ manifestPath }, maintenanceOperation(root)); }
  catch (error) { return error; }
  return undefined;
}
