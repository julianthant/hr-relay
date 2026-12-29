import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { runSecureEnvironmentBootstrap } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import * as isolation from "../../../../src/backend/app/config/runtime-isolation.js";
import * as display from "../../../../src/backend/app/host/primary-display.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { FlatStartCleanIntentSchema } from "../../../../src/backend/storage/maintenance/flat-start-clean.js";
import { file, retainedStorageBackup, StorageBackupSchema } from "../../../../src/backend/storage/maintenance/existing-data-backup-files.js";
import { HOST_PRIMARY_DISPLAY_ENV } from "../../../../src/models/config/host-display.js";
import { createHistoricalFlatProfileFixture } from "../../../support/fixtures/storage/historical-flat-profile-fixture.js";

vi.mock("../../../../src/backend/app/config/runtime-isolation.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../src/backend/app/config/runtime-isolation.js")>(),
  runtimeProfile: "development",
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function selectWorkspace(workspace: string) {
  vi.spyOn(isolation, "applicationDataWorkspace").mockReturnValue(workspace);
  vi.stubEnv(HOST_PRIMARY_DISPLAY_ENV, undefined);
  vi.spyOn(display, "probePrimaryDisplayAsync").mockResolvedValue({
    state: "detected", screenWidth: 1512, screenHeight: 982, source: "system_profiler",
  });
  return vi.spyOn(process.stderr, "write").mockReturnValue(true);
}

it.each([false, true])("boots supported flat storage without shutdown debt through its cleanup owner, never initialized=%s", async neverInitialized => {
  const f = await createHistoricalFlatProfileFixture({ neverInitialized });
  const stderr = selectWorkspace(f.workspace);
  const argv = [...process.argv];
  const database = readFileSync(f.databasePath);
  const report = readFileSync(f.reportPath);
  let dispatched = false;
  try {
    await runSecureEnvironmentBootstrap(["cli", "dashboard"], {
      acquireLifetimeLock: async () => f.lifetime,
      assertEnvironment: () => undefined,
      installCrashHandlers: () => undefined,
      runCli: async admission => {
        dispatched = true;
        admission.assertLive();
        assert.equal(admission.machine.requiresFlatStoreMigration(), false);
        assert.deepEqual(admission.readProfileRegistry().profiles, []);
        const reference = retainedStorageBackup(f.workspace, admission.locator.installationId);
        assert.ok(reference);
        const archive = StorageBackupSchema.parse(JSON.parse(file(reference.backupPath).bytes.toString("utf8")));
        assert.equal(archive.kind, "flat-native6-archive");
        const source = archive.files.find(entry => entry.path === "profile/state.db");
        assert.ok(source);
        assert.deepEqual(readFileSync(join(reference.backupPath, "..", "files", source.path)), database);
        const completed = FlatStartCleanIntentSchema.parse(JSON.parse(readFileSync(
          join(f.workspace, ".tracker", "control", "flat-start-clean-complete.json"), "utf8")));
        assert.equal(completed.phase, "complete");
        assert.equal(completed.operationId, archive.operationId);
        assert.equal(existsSync(f.databasePath), false);
        assert.equal(existsSync(f.protectedPath), false);
        assert.deepEqual(readFileSync(f.reportPath), report);
      },
    });
    assert.equal(dispatched, true);
    assert.deepEqual(stderr.mock.calls, []);
  } finally {
    process.argv.splice(0, process.argv.length, ...argv);
    await f.close();
  }
});

it("boots a genuinely fresh workspace without an unfinished shutdown backup warning", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-first-launch-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const stderr = selectWorkspace(workspace);
  const argv = [...process.argv];
  let dispatched = false;
  try {
    assert.equal(existsSync(join(workspace, ".tracker")), false);
    await runSecureEnvironmentBootstrap(["cli", "dashboard"], {
      acquireLifetimeLock: async () => lifetime,
      assertEnvironment: () => undefined,
      installCrashHandlers: () => undefined,
      runCli: async admission => {
        dispatched = true;
        admission.assertLive();
        assert.deepEqual(admission.readProfileRegistry().profiles, []);
        assert.ok(existsSync(join(workspace, ".tracker", "control", "installation.json")));
        for (const parent of ["control", "data"]) {
          assert.equal(existsSync(join(workspace, ".tracker", parent, "shutdown-backup.pending.json")), false);
          assert.equal(existsSync(join(workspace, ".tracker", parent, "stop-incomplete")), false);
        }
      },
    });
    assert.equal(dispatched, true);
    assert.deepEqual(stderr.mock.calls, []);
  } finally {
    process.argv.splice(0, process.argv.length, ...argv);
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});
