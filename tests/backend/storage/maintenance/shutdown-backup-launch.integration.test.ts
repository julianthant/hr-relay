import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { withStoppedMachineStorage } from "../../../../src/backend/app/composition/storage-compose.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { currentBuildId } from "../../../../src/backend/runtime/build-id.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import * as installation from "../../../../src/backend/storage/admission/installation.js";
import * as custody from "../../../../src/backend/storage/maintenance/windows-root-custody.js";
import { retainCleanShutdownBackups } from "../../../../src/backend/storage/maintenance/clean-shutdown-backups.js";
import { AutomaticShutdownBackupError, createShutdownBackupLaunch, readPendingShutdownBackup, writePendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { isStartupProfileHeld } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { verifyStoppedBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { testProcessImport } from "../../../support/compiled-process.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";

vi.mock("../../../../src/backend/storage/maintenance/clean-shutdown-backups.js", async importOriginal => {
  const original = await importOriginal<typeof import("../../../../src/backend/storage/maintenance/clean-shutdown-backups.js")>();
  return { ...original, retainCleanShutdownBackups: vi.fn(original.retainCleanShutdownBackups.bind(original)) };
});

function failContextRead() {
  const census = custody.windowsClosureCensus.bind(custody);
  return vi.spyOn(custody, "windowsClosureCensus").mockImplementationOnce((...args) => {
    const check = installation.assertInstallationLease.bind(installation);
    const lease = vi.spyOn(installation, "assertInstallationLease")
      .mockImplementationOnce(check)
      .mockImplementationOnce(() => { throw new Error("context read failed"); });
    try { return census(...args); }
    finally { lease.mockRestore(); }
  });
}

it.each([
  "machine", "build", "busy", "abort", "lost operation", "context read", "aggregate", "aggregate busy", "wrapped unproved",
] as const)("preserves the pending shutdown note after %s", async fault => {
  const f = await createBoundProfileFixture();
  const id = f.admission.profileBinding.profileId;
  f.admission.release();
  f.machine.release();
  const unproved = new Error("windows-root-unproved");
  const busy = new Error("windows-root-busy");
  const reason = fault === "aggregate" || fault === "wrapped unproved" ? unproved : busy;
  const failure = fault === "aggregate" || fault === "aggregate busy"
    ? new AggregateError([new Error("unexpected failure"), reason], reason.message, { cause: reason })
    : reason;
  if (fault === "abort") failure.name = "AbortError";
  const launch = createShutdownBackupLaunch({
    withStoppedMachineStorage: fault === "machine" ? async () => { throw failure; } : withStoppedMachineStorage,
    isStartupProfileHeld: () => false,
    startupBuild() {
      if (fault === "build") throw failure;
      return currentBuildId();
    },
    profileBrowserClosure: {
      ...profileBrowserClosure,
      async probeClosed(options) {
        await profileBrowserClosure.probeClosed(options);
        if (fault === "wrapped unproved") return;
        if (fault === "lost operation") {
          assert.ok("assertLive" in options.owner);
          options.owner.machine.maintenanceOperation().release();
        }
        throw failure;
      },
    },
  });
  const warnings = vi.spyOn(process.stderr, "write");
  const context = fault === "context read" && process.platform === "win32" ? failContextRead() : undefined;
  try {
    writePendingShutdownBackup(f.workspace, [id]);
    if (fault === "wrapped unproved") vi.mocked(retainCleanShutdownBackups).mockRejectedValueOnce(failure);
    const stop = launch.backupNotedPeopleAtCleanShutdown(f.workspace, f.lifetime, manualClock(new Date("2026-11-02T12:00:00.000Z")));
    if (process.platform === "win32" && fault === "busy") {
      await stop;
      assert.equal(warnings.mock.calls.filter(([line]) => String(line).includes("Backup not made. A file is busy.")).length, 1);
    } else {
      await assert.rejects(stop, error => {
        assert.ok(error instanceof AutomaticShutdownBackupError);
        if (context) {
          assert.ok(error.cause instanceof Error);
          assert.equal(error.cause.message, "windows-root-unproved");
          assert.equal(error.cause.cause, undefined);
        } else if (fault === "wrapped unproved" && process.platform === "win32") {
          assert.ok(error.cause instanceof Error);
          assert.equal(error.cause.message, "windows-backup-published");
          assert.ok(error.cause.cause === failure);
        } else if (fault === "lost operation" && process.platform === "win32") {
          assert.ok(error.cause instanceof Error && "code" in error.cause);
          assert.equal(error.cause.code, "RUNTIME_OFFLINE_OPERATION_UNAVAILABLE");
        } else assert.ok(error.cause === failure);
        return true;
      });
      assert.equal(warnings.mock.calls.some(([line]) => String(line).includes("Backup not made.")), false);
      assert.equal(warnings.mock.calls.some(([line]) => /Backup could not be confirmed|Backup made|context read failed/u.test(String(line))), false);
    }
    assert.deepEqual(readPendingShutdownBackup(f.workspace), new Set([id]));
    f.lifetime.assertHeld();
  } finally {
    context?.mockRestore();
    warnings.mockRestore();
    await f.close();
  }
});

const shutdownBackupAfterProbe = (probeClosed: typeof profileBrowserClosure.probeClosed) => createShutdownBackupLaunch({
  withStoppedMachineStorage,
  isStartupProfileHeld: () => false,
  profileBrowserClosure: { ...profileBrowserClosure, probeClosed },
  startupBuild: currentBuildId,
}).backupRegisteredPeopleAtCleanShutdown;

it.each(["matching", "different", "unavailable"] as const)("verifies a shutdown backup with a %s copy digest", async digest => {
  const fixture = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  const profileId = fixture.admission.profileBinding.profileId;
  const directory = join(fixture.stateRoot, "backups", "authority");
  fixture.admission.release();
  fixture.machine.release();
  const sql = vi.spyOn(DatabaseSync.prototype, "prepare");
  const images = vi.spyOn(DatabaseSync.prototype, "serialize");
  const checks = () => sql.mock.calls.filter(([query]) => query === "PRAGMA quick_check(1)").length;
  const scans = () => sql.mock.calls.filter(([query]) => query === "SELECT * FROM command_audits ORDER BY id").length;
  let source: number[] | undefined, faultObserved = false;
  const backup = shutdownBackupAfterProbe(async options => {
    source = [checks(), scans()];
    await profileBrowserClosure.probeClosed(options);
    if (digest !== "matching") images.mockImplementationOnce(() => {
      faultObserved = true;
      if (digest === "unavailable") throw new Error("fixture-image-unavailable");
      return Buffer.alloc(128);
    });
  });
  try {
    assert.deepEqual(await backup(fixture.workspace, fixture.lifetime, clock), new Set([profileId]));
    assert.deepEqual(source, [1, 1], "fully inspect the stopped source before probing its browsers");
    assert.equal(faultObserved, digest !== "matching");
    const copyScans = digest === "matching" ? 1 : 2;
    assert.deepEqual([checks(), scans()], [2, copyScans], "check both databases and only reuse the domain scan on a digest match");
    const names = readdirSync(directory).filter(value => value.endsWith(".shutdown.sqlite.manifest.json"));
    assert.equal(names.length, 1);
    const [name] = names;
    assert.ok(name);
    await withStoppedMachineStorage(fixture.workspace, fixture.lifetime, (machine, owned) => {
      const owner = machine.profiles.admitStoppedProfileRepair(profileId, machine.machine.maintenanceOperation());
      owned.push(owner);
      const { manifest } = verifyStoppedBackupManifestAtPath(owner, join(directory, name));
      assert.equal(manifest.profileId, profileId);
      return Promise.resolve();
    });
    assert.deepEqual([checks(), scans()], [3, copyScans + 1], "the restore verifier independently runs both checks");
  } finally {
    images.mockRestore();
    sql.mockRestore();
    await fixture.close();
  }
});

type Fixture = Awaited<ReturnType<typeof createBoundProfileFixture>>;
type ProbeOwner = Parameters<typeof profileBrowserClosure.probeClosed>[0]["owner"];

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
  const backup = shutdownBackupAfterProbe(async options => {
    const { owner } = options;
    await profileBrowserClosure.probeClosed(options);
    change(fixture, owner);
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

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const restartClock = manualClock(new Date("2026-10-15T20:00:00.000Z"));

const evidenceScan = "SELECT * FROM run_checkpoints ORDER BY run_id,node_id";

async function restartScans(workspace: string, profileId: string) {
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const inspect = AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup.bind(AuthorityDatabase.stopped);
  const sql = vi.spyOn(DatabaseSync.prototype, "prepare");
  let full: number | undefined;
  const startup = vi.spyOn(AuthorityDatabase.stopped, "inspectRegisteredPersonAtStartup").mockImplementation((...args) => {
    const first = sql.mock.calls.length;
    try { return inspect(...args); }
    finally { full ??= sql.mock.calls.slice(first).filter(([query]) => query === "PRAGMA quick_check(1)").length; }
  });
  try {
    await initializeRegisteredPersonStores(workspace, lifetime, { primaryDisplay: null }, restartClock);
    return { full, held: isStartupProfileHeld(lifetime, profileId), scanned: sql.mock.calls.some(([query]) => query === evidenceScan) };
  } finally { startup.mockRestore(); sql.mockRestore(); await lifetime.close(); }
}

async function restartInspections(workspace: string, profileId: string) {
  const { full, held } = await restartScans(workspace, profileId);
  return { full, held };
}

async function quit(workspace: string, probeClosed: typeof profileBrowserClosure.probeClosed = (...args) => profileBrowserClosure.probeClosed(...args)) {
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  try { return await shutdownBackupAfterProbe(probeClosed)(workspace, lifetime, restartClock); }
  finally { await lifetime.close(); }
}

function write(path: string, statement: string): void {
  const raw = new DatabaseSync(path);
  try { raw.exec(statement); } finally { raw.close(); }
}

async function afterWorkSession(withRun = false) {
  const f = await createBoundProfileFixture();
  cleanups.push(() => f.close());
  if (withRun) {
    const database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "shutdown-receipt" },
      { credentials: boundProfileCredentials(f.admission) });
    try {
      database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
      database.authority.runs.enqueue(runRecordOf({ seed: 1, workflow: "person-lookup" }));
    } finally { database.close(); }
  }
  const profileId = f.admission.profileBinding.profileId, receipt = join(f.stateRoot, ".startup-inspection.json");
  await f.closeController();
  assert.deepEqual(await restartInspections(f.workspace, profileId), { full: 1, held: false });
  assert.ok(existsSync(receipt));
  write(f.path, "CREATE TABLE shutdown_receipt_work(id); DROP TABLE shutdown_receipt_work");
  return { f, profileId, receipt };
}

it("lets the first start after a day's work reuse the quit-time inspection and evidence-plan claim", async () => {
  const { f, profileId, receipt } = await afterWorkSession();
  assert.deepEqual(await quit(f.workspace), new Set([profileId]));
  assert.ok(existsSync(receipt));
  assert.deepEqual(await restartScans(f.workspace, profileId), { full: 0, held: false, scanned: false });
});

it("drops the evidence-plan claim when the quit image changed its inputs and scans on the next start", async () => {
  const { f, profileId, receipt } = await afterWorkSession(true);
  const later = "strftime('%Y-%m-%dT%H:%M:%fZ',updated_at,'+1 second')";
  write(f.path, `UPDATE runs SET updated_at=${later}, lifecycle_json=json_set(lifecycle_json,'$.updatedAt',${later})`);
  assert.deepEqual(await quit(f.workspace), new Set([profileId]));
  assert.ok(existsSync(receipt));
  assert.deepEqual(await restartScans(f.workspace, profileId), { full: 0, held: false, scanned: true });
  assert.deepEqual(await restartScans(f.workspace, profileId), { full: 0, held: false, scanned: false });
});

type WorkSession = Awaited<ReturnType<typeof afterWorkSession>>;

function killAfterInspection({ f }: WorkSession): Promise<void> {
  const child = spawnSync(process.execPath, ["--import", testProcessImport(), "--input-type=module", "-e", `
    import { withStoppedMachineStorage } from "./src/backend/app/composition/storage-compose.ts";
    import { profileBrowserClosure } from "./src/backend/runtime/browser/profile-browser-closure.ts";
    import { currentBuildId } from "./src/backend/runtime/build-id.ts";
    import { RuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.ts";
    import { createShutdownBackupLaunch } from "./src/backend/storage/maintenance/shutdown-backup-launch.ts";
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    const { backupRegisteredPeopleAtCleanShutdown } = createShutdownBackupLaunch({ withStoppedMachineStorage, isStartupProfileHeld: () => false,
      startupBuild: currentBuildId, profileBrowserClosure: { ...profileBrowserClosure, async probeClosed(options) {
        await profileBrowserClosure.probeClosed(options);
        process.kill(process.pid, "SIGKILL");
      } } });
    await backupRegisteredPeopleAtCleanShutdown(process.argv[1], lifetime);
  `, f.workspace], { encoding: "utf8" });
  assert.equal(child.signal, "SIGKILL", child.stderr);
  return Promise.resolve();
}

const interruptedQuits: { end: string; withRun?: true; held: boolean; interrupt: (session: WorkSession) => Promise<void> }[] = [
  { end: "a failed source inspection", withRun: true, held: true, async interrupt({ f }) {
    write(f.path, "UPDATE runs SET envelope_json=json_set(envelope_json,'$.unrecognizedFixtureField',1)");
    await assert.rejects(quit(f.workspace), AutomaticShutdownBackupError);
  } },
  { end: "a crash after the inspection", held: false, async interrupt({ f }) {
    await assert.rejects(quit(f.workspace, async options => {
      await profileBrowserClosure.probeClosed(options);
      throw new Error("shutdown-crash-fixture");
    }), AutomaticShutdownBackupError);
  } },
  { end: "a retention failure", held: false, async interrupt({ f }) {
    vi.mocked(retainCleanShutdownBackups).mockRejectedValueOnce(new Error("shutdown-retention-fixture"));
    await assert.rejects(quit(f.workspace), AutomaticShutdownBackupError);
  } },
  { end: "a SIGKILL after the inspection", held: false, interrupt: killAfterInspection },
];

it.each(interruptedQuits)("leaves no startup receipt after $end and fully inspects the next start", async ({ withRun, held, interrupt }) => {
  const session = await afterWorkSession(withRun);
  await interrupt(session);
  assert.equal(existsSync(session.receipt), false);
  assert.deepEqual(await restartInspections(session.f.workspace, session.profileId), { full: 1, held });
});

const outsideChanges: { change: string; apply: (path: string) => void }[] = [
  { change: "an outside write", apply: path => { write(path, "CREATE TABLE outside_change(id); DROP TABLE outside_change"); } },
  { change: "a byte-identical replacement", apply(path) {
    copyFileSync(path, `${path}.replacement`);
    renameSync(`${path}.replacement`, path);
  } },
];

it.each(outsideChanges)("fully inspects the next start after $change following the quit-time receipt", async ({ apply }) => {
  const { f, profileId, receipt } = await afterWorkSession();
  assert.deepEqual(await quit(f.workspace), new Set([profileId]));
  assert.ok(existsSync(receipt));
  apply(f.path);
  assert.deepEqual(await restartInspections(f.workspace, profileId), { full: 1, held: false });
});
