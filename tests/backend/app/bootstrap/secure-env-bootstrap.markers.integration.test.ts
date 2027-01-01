import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { initializeDashboard, runSecureEnvironmentBootstrap } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import * as isolation from "../../../../src/backend/app/config/runtime-isolation.js";
import * as display from "../../../../src/backend/app/host/primary-display.js";
import * as stores from "../../../../src/backend/app/composition/startup-person-stores.js";
import { RuntimeLifetimeLock, RuntimeLifetimeLockReleasedError } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { openShutdownMarkers } from "../../../../src/backend/storage/maintenance/shutdown-markers.js";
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

it("dispatches the explicit stopped marker command through preparation without settling pending people", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-dispatch-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const initial = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  const registry = initial.readProfileRegistry();
  initial.release();
  const data = join(workspace, ".tracker", "data");
  const control = join(workspace, ".tracker", "control");
  const bytes = '{"people":["00000000-0000-4000-8000-000000000001"],"stopping":true}\n';
  writeFileSync(join(data, "shutdown-backup.pending.json"), bytes, { mode: 0o600 });
  writeFileSync(join(data, "stop-incomplete"), "", { mode: 0o600 });
  const stderr = selectWorkspace(workspace);
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const runCli = vi.fn(async () => undefined);
  const argv = [...process.argv];
  const exitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    await runSecureEnvironmentBootstrap([
      "cli", "storage", "upgrade", "--shutdown-markers", "--confirm-backend-and-launchers-stopped",
    ], { acquireLifetimeLock: async () => lifetime, runCli });
    assert.equal(runCli.mock.calls.length, 0);
    assert.deepEqual(stdout.mock.calls, [[
      "storage upgrade: shutdown markers current; backend and launcher closure was operator-confirmed\n",
    ]]);
    assert.deepEqual(stderr.mock.calls, []);
    assert.equal(process.exitCode, undefined);
    assert.equal(readFileSync(join(control, "shutdown-backup.pending.json"), "utf8"), bytes);
    assert.equal(readFileSync(join(control, "stop-incomplete"), "utf8"), "");
    assert.equal(existsSync(join(data, "shutdown-backup.pending.json")), false);
    assert.equal(existsSync(join(data, "stop-incomplete")), false);
    assert.throws(() => lifetime.assertHeld(), RuntimeLifetimeLockReleasedError);
    const successor = await RuntimeLifetimeLock.acquire(0);
    try {
      const current = acquireEntrypointAdmission(workspace, "shared", successor);
      try {
        assert.deepEqual(current.readProfileRegistry(), registry);
        assert.deepEqual(openShutdownMarkers(workspace).readPending(), JSON.parse(bytes));
      } finally { current.release(); }
    } finally { await successor.close(); }
  } finally {
    process.argv.splice(0, process.argv.length, ...argv);
    process.exitCode = exitCode;
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it.each(["released", "invalid"] as const)("refuses a %s startup root before consuming stop evidence", async kind => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-invalid-root-")));
  const lock = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lock);
  admission.release();
  const marker = join(workspace, ".tracker", "control", "stop-incomplete");
  const stderr = selectWorkspace(workspace);
  try {
    writeFileSync(marker, "", { mode: 0o600 });
    await lock.close();
    const root = () => kind === "released" ? lock : {} as RuntimeLifetimeLock;
    const host = vi.fn(async () => { throw new Error("startup must not reach host probing"); });
    await assert.rejects(initializeDashboard(workspace, root, host), error => kind === "released"
      ? error instanceof RuntimeLifetimeLockReleasedError : error instanceof Error && error.message === "exclusive-root-lifetime-required");
    assert.equal(readFileSync(marker, "utf8"), "");
    assert.deepEqual(stderr.mock.calls, []);
    assert.deepEqual(host.mock.calls, []);
  } finally {
    await lock.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("keeps the current owner's stop when it arrives at the startup consumption boundary", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-owner-startup-")));
  const lock = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lock);
  admission.release();
  const marker = join(workspace, ".tracker", "control", "stop-incomplete");
  const stderr = selectWorkspace(workspace);
  const controller = new AbortController();
  const failure = new Error("synthetic startup boundary");
  let checkedStop = false;
  try {
    const root = () => {
      openShutdownMarkers(workspace).noteStop();
      controller.abort();
      return lock;
    };
    await assert.rejects(initializeDashboard(workspace, root, async () => { throw failure; }, () => {
      checkedStop = true;
      return controller.signal.aborted;
    }), error => error === failure);
    assert.equal(checkedStop, true);
    assert.equal(readFileSync(marker, "utf8"), "");
    assert.deepEqual(stderr.mock.calls, []);
  } finally {
    await lock.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("refuses malformed pending backup evidence before any startup mutation", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-malformed-debt-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const initial = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  initial.release();
  const control = join(workspace, ".tracker", "control");
  const pending = join(control, "shutdown-backup.pending.json");
  const stop = join(control, "stop-incomplete");
  const stderr = selectWorkspace(workspace);
  const argv = [...process.argv];
  const runCli = vi.fn(async () => undefined);
  using prepare = vi.spyOn(stores, "prepareApplicationDataWorkspace");
  using initialize = vi.spyOn(stores, "initializeRegisteredPersonStores");
  try {
    writeFileSync(pending, "{", { mode: 0o600 });
    writeFileSync(stop, "", { mode: 0o600 });
    await assert.rejects(runSecureEnvironmentBootstrap(["cli", "dashboard"], {
      acquireLifetimeLock: async () => lifetime,
      assertEnvironment: () => undefined,
      installCrashHandlers: () => undefined,
      runCli,
    }), SyntaxError);
    assert.deepEqual(prepare.mock.calls, []);
    assert.deepEqual(initialize.mock.calls, []);
    assert.deepEqual(runCli.mock.calls, []);
    assert.deepEqual(stderr.mock.calls, []);
    assert.equal(readFileSync(pending, "utf8"), "{");
    assert.equal(readFileSync(stop, "utf8"), "");
  } finally {
    process.argv.splice(0, process.argv.length, ...argv);
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});
