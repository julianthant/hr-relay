import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { it, vi } from "vitest";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { isOfflineMaintenanceOperationActive } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery } from "../../../../src/backend/storage/source-closure.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { OfflineAuthorityRestoreService, OfflineRestoreFailure } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

it("keeps the restore descriptor and stopped custody when source verification and close both fail", async () => {
  const profile = await createBoundProfileFixture();
  const { admission, lifetime, path, stateRoot, workspace } = profile;
  const clock = manualClock(new Date("2026-11-16T09:00:00.000Z"));
  const credentials = boundProfileCredentials(admission);
  const directory = join(stateRoot, "backups", "authority");
  const sourceError = new Error("injected restore manifest verification failure");
  const closeError = new Error("injected restore manifest close failure");
  const open = fs.openSync, stat = fs.fstatSync, close = fs.closeSync;
  let descriptor: number | undefined;
  try {
    const database = AuthorityDatabase.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "restore-close-failure" },
      clock, undefined, undefined, undefined, credentials);
    const backup = await (async () => {
      try {
        return await new AuthorityBackupService(admission, database, { directory }, clock)
          .request({ trigger: "schema-migration", requiredGeneration: database.getMeta().authorityGeneration });
      } finally { database.close(); }
    })();
    const manifest = backup.manifests[0];
    assert.ok(manifest);
    const manifestPath = join(directory, `${manifest.backupFileName}.manifest.json`);
    const restore = new OfflineAuthorityRestoreService(profileBrowserClosure, admission, {
      authorityPath: path, suspectDirectory: join(stateRoot, "backups", "suspects"), busyTimeoutMs: 250,
      processLockRoot: join(workspace, rebuildRuntimeIsolation.processLockRoot),
    }, async () => undefined, clock, undefined, credentials);
    const operation = admission.acquireOfflineMaintenance();
    let checkingWitness = false, stagedPath: string | undefined;
    const begin = RuntimeAdmission.prototype.beginAuthorityRestore;
    vi.spyOn(RuntimeAdmission.prototype, "beginAuthorityRestore").mockImplementation(function (this: RuntimeAdmission, input, proof) {
      stagedPath = input.stagedPath;
      checkingWitness = true;
      try { begin.call(this, input, proof); } finally { checkingWitness = false; }
    });
    vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
      const opened = open(target, flags, mode);
      if (checkingWitness && target === manifestPath) descriptor = opened;
      return opened;
    });
    vi.spyOn(fs, "fstatSync").mockImplementation((fd, options) => {
      if (fd === descriptor) throw sourceError;
      return stat(fd, options);
    });
    vi.spyOn(fs, "closeSync").mockImplementation(fd => {
      if (fd === descriptor) throw closeError;
      close(fd);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(restore.restore({ manifestPath }, operation), (error: unknown) => {
        assert.ok(error instanceof OfflineRestoreFailure);
        assert.equal(error.authorityState, "unchanged");
        assert.ok(error.cause instanceof AuthoritySourceClosureUnprovedError, "restore must preserve the unproved closure");
        const witnessFailure: unknown = error.cause.cause;
        assert.ok(witnessFailure instanceof AuthoritySourceClosureUnprovedError);
        assert.equal(witnessFailure.errors.length, 2);
        assert.equal(witnessFailure.errors[0], sourceError);
        assert.equal(witnessFailure.errors[1], closeError);
        return true;
      });
      assert.ok(descriptor !== undefined);
      assert.equal(stat(descriptor).ino, fs.statSync(manifestPath).ino);
      assert.ok(stagedPath !== undefined && fs.existsSync(stagedPath));
      assert.equal(isOfflineMaintenanceOperationActive(operation), true);
      assert.throws(() => profile.machine.release(), AuthoritySourceClosureUnprovedError);
      await assert.rejects(lifetime.close(), AuthoritySourceClosureUnprovedError);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      if (descriptor !== undefined) close(descriptor);
      const recovery = createBrowserSourceRecovery();
      try { lifetime.assertSourceCustody(); }
      catch (error) {
        if (!(error instanceof AuthoritySourceClosureUnprovedError)) throw error;
        recovery.retain(error);
      }
      await recovery.prove(async () => { operation.release(); });
    }
  } finally { await profile.close(); }
});
