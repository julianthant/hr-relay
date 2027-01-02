import assert from "node:assert/strict";
import fs, { existsSync, readdirSync, readFileSync } from "node:fs";
import * as windowsPaths from "../../../../src/backend/storage/windows-private-path.js";
import { dirname, join, relative } from "node:path";
import { channel } from "node:diagnostics_channel";
import * as entry from "../../../../src/backend/app/host/backend-entry.js";
import * as roots from "../../../../src/backend/storage/maintenance/windows-root-custody.js";
import { checkCloseFailure, childDiagnostics, maskedChild, traceBackup } from "./custody-availability.windows-diagnostics.js";
import { vi } from "vitest";
import { initializeDashboard } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { backupNotedPeopleAtCleanShutdown, backupRegisteredPeopleAtCleanShutdown } from "../../../../src/backend/app/composition/shutdown-backup.js";
import * as startup from "../../../../src/backend/app/composition/startup-person-stores.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import * as closure from "../../../../src/backend/storage/maintenance/process-closure.js";
import * as retention from "../../../../src/backend/storage/maintenance/clean-shutdown-backups.js";
import * as attempts from "../../../../src/backend/storage/maintenance/windows-backup-attempt.js";
import { parseIsolatedImportBackupManifest } from "../../../../src/backend/storage/maintenance/isolated-library-import.js";
import { readPendingShutdownBackup, writePendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { writePrivateStage } from "../../../../src/backend/storage/private-path.js";
import { parseBackupManifestFile } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { testProcessImport } from "../../../support/compiled-process.js";
import { credentialKeychainTestEnvironment } from "../../../support/helpers/credential-keychain-fake.js";
import { captureNode } from "../../../support/helpers/owned-child.js";

type Profile = {
  workspace: string; stateRoot: string; lifetime: RuntimeLifetimeLock;
  admission: { release(): void }; machine: { release(): void };
  closeController(): Promise<void>;
};
const clock = manualClock(new Date("2026-11-04T02:00:00.000Z"));

export async function crashBackup(workspace: string, directory: string, point: "copy" | "move") {
  const args = ["--import", testProcessImport(), "--input-type=module", "-e", `
    import fs from "node:fs";
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    import { resolve } from "node:path";
    import { publishWindowsPrivateFile } from "./src/backend/storage/windows-private-path.ts";
    globalThis.move = (stage, target) => {
      if (process.argv[3] !== "move" || !target.endsWith(".manifest.json")) return publishWindowsPrivateFile(stage, target);
      fs.writeFileSync(resolve(process.argv[1], process.argv[2], "../../dashboard.db-wal"), "", { flag: "wx" });
      publishWindowsPrivateFile(stage, target);
      report("move-published");
      process.exit(73);
    };
    registerHooks({ resolve(specifier, context, next) {
      if (specifier.endsWith("/windows-private-path.js") && context.parentURL?.includes("windows-backup-custody")) {
        return { shortCircuit: true, url: "data:text/javascript,export const publishWindowsPrivateFile = globalThis.move" };
      }
      return next(specifier, context);
    } });
    ${point === "move" ? childDiagnostics : ""}
    const { RuntimeLifetimeLock } = await import("./src/backend/storage/admission/lifetime-lock.ts");
    const { backupRegisteredPeopleAtCleanShutdown } = await import("./src/backend/app/composition/shutdown-backup.ts");
    const chmod = fs.chmodSync;
    fs.chmodSync = (file, mode) => {
      if (process.argv[3] === "copy" && String(file).endsWith(".sqlite.tmp")) process.exit(73);
      return chmod(file, mode);
    };
    syncBuiltinESMExports();
    const lock = await RuntimeLifetimeLock.acquire(0);
    if (process.argv[3] === "move") report("move-start");
    try { await backupRegisteredPeopleAtCleanShutdown(process.argv[1], lock); }
    catch (error) {
      if (process.argv[3] === "move") report("move-refused", error);
      throw error;
    }
    finally { await lock.close(); }
  `, workspace, relative(workspace, directory), point];
  const root = dirname(dirname(directory)).toLowerCase();
  assert.ok(!args.join(" ").replaceAll("/", "\\").toLowerCase().includes(root), "windows-root-command");
  const child = captureNode(args, { env: credentialKeychainTestEnvironment(process.env), timeoutMs: 60_000 });
  await assert.rejects(point === "move" ? maskedChild(child) : child, { code: 73 });
}

function checkSetAside(stage: string) {
  for (const read of [parseBackupManifestFile, parseIsolatedImportBackupManifest]) {
    assert.throws(() => read(stage), { name: "WindowsBackupPendingError", message: "windows-backup-pending" });
  }
}

function checkDirectReads(good: string, final: string, stage: string) {
  for (const read of [parseBackupManifestFile, parseIsolatedImportBackupManifest]) {
    assert.equal(good, join(dirname(good), read(good).backupFileName + ".manifest.json"));
    assert.throws(() => read(final), /windows-backup-pending/u);
  }
  fs.renameSync(final, stage);
  checkSetAside(stage);
  fs.renameSync(stage, final);
}

async function checkDashboardRecovery(workspace: string, first: RuntimeLifetimeLock, id: string,
  { check, trace }: { check: () => void; trace: ReturnType<typeof traceBackup> }) {
  trace.phase("dashboard-start");
  const start = startup.initializeRegisteredPersonStores;
  using stores = vi.spyOn(startup, "initializeRegisteredPersonStores").mockImplementation(async (...args) => {
    assert.ok(args[0] === workspace && args[1] === first);
    await start(...args);
    assert.deepEqual(readPendingShutdownBackup(workspace), new Set([id]));
    check();
    trace.phase("dashboard-replay");
  });
  await initializeDashboard(workspace, () => first, async () => ({ primaryDisplay: null }));
  assert.equal(stores.mock.calls.length, 1);
}

async function checkFinalMove(f: Profile, id: string, directory: string, previous: string) {
  const manifests = () => readdirSync(directory).filter(name => name.endsWith(".manifest.json"));
  const good = join(directory, previous), bytes = readFileSync(good);
  const database = good.slice(0, -".manifest.json".length), original = readFileSync(database);
  writePendingShutdownBackup(f.workspace, [id]);
  using trace = traceBackup("move-child");
  await crashBackup(f.workspace, directory, "move");
  trace.phase("move-files");
  const interrupted = manifests().find(name => name !== previous), note = readdirSync(directory).find(name => name.endsWith(".attempt"));
  assert.ok(interrupted && note);
  assert.ok(existsSync(join(f.stateRoot, "dashboard.db-wal")));
  const final = join(directory, interrupted), stage = join(directory, note.replace(/attempt$/u, "manifest.json.tmp"));
  checkDirectReads(good, final, stage);
  writePrivateStage(stage, Buffer.from("occupied"));
  const check = () => {
    assert.deepEqual(readFileSync(good), bytes);
    assert.deepEqual(readFileSync(database), original);
    assert.throws(() => parseBackupManifestFile(final), /windows-backup-pending/u);
  };
  check();
  const first = await RuntimeLifetimeLock.acquire(0);
  try {
    await checkDashboardRecovery(f.workspace, first, id, { check, trace });
    assert.equal(readPendingShutdownBackup(f.workspace), undefined);
    assert.equal(manifests().length, 3);
    trace.phase("explicit-backup");
    await backupRegisteredPeopleAtCleanShutdown(f.workspace, first, clock).catch((error: unknown) => trace.failed(error));
    assert.equal(manifests().length, 4);
    check();
  } finally { await first.close(); }
  fs.renameSync(good, good + ".retiring");
  const second = await RuntimeLifetimeLock.acquire(0);
  using _refusals = watchRefusals(trace);
  try {
    trace.phase("occupied-start");
    await startup.initializeRegisteredPersonStores(f.workspace, second, { primaryDisplay: null }, clock);
    assert.deepEqual(readFileSync(good + ".retiring"), bytes);
    assert.deepEqual(readFileSync(database), original);
    assert.equal(readFileSync(stage, "utf8"), "occupied");
    trace.phase("free-stage");
    fs.unlinkSync(stage);
    trace.phase("freed-start");
    await startup.initializeRegisteredPersonStores(f.workspace, second, { primaryDisplay: null }, clock);
    assert.equal(existsSync(final), false);
    assert.equal(existsSync(join(directory, note)), false);
    assert.ok(existsSync(stage));
    checkSetAside(stage);
    assert.deepEqual(readFileSync(database), original);
  } finally { await second.close(); }
}

function watchRefusals(trace: ReturnType<typeof traceBackup>) {
  const recover = attempts.recoverWindowsAttempts;
  const resume = retention.resumeShutdownBackupRetirement;
  const recovery = vi.spyOn(attempts, "recoverWindowsAttempts").mockImplementation((...args) => {
    try {
      return recover(...args);
    } catch (error) {
      trace.refused(error);
      throw error;
    }
  });
  const retirement = vi.spyOn(retention, "resumeShutdownBackupRetirement").mockImplementation(async (...args) => {
    try {
      return await resume(...args);
    } catch (error) {
      trace.refused(error);
      throw error;
    }
  });
  return { [Symbol.dispose]() {
    recovery.mockRestore();
    retirement.mockRestore();
  } };
}

async function checkLinkedMove(f: Profile, directory: string, previous: string) {
  using trace = traceBackup("move-child");
  await crashBackup(f.workspace, directory, "move");
  trace.phase("move-files");
  const names = readdirSync(directory);
  const interrupted = names.find(name => name.endsWith(".manifest.json") && name !== previous);
  const note = names.find(name => name.endsWith(".attempt"));
  assert.ok(interrupted && note);
  assert.equal(names.some(name => name.endsWith(".logs.tmp")), false);
  const final = join(directory, interrupted);
  const stage = join(directory, note.replace(/attempt$/u, "manifest.json.tmp"));
  const bytes = readFileSync(final);
  const broken = join(directory, ".authority-00000000-0000-4000-8000-000000000001");
  writePrivateStage(broken + ".sqlite.tmp", Buffer.from("keep"));
  fs.linkSync(broken + ".sqlite.tmp", broken + ".attempt");
  const snapshot = () => readdirSync(directory).sort().map(name => [name, readFileSync(join(directory, name))]);
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const restart = () => startup.initializeRegisteredPersonStores(f.workspace, lifetime, { primaryDisplay: null }, clock);
  const proof = vi.spyOn(closure, "windowsCommandState").mockReturnValue("unproved");
  try {
    trace.phase("linked-start");
    const linked = snapshot();
    await restart();
    assert.deepEqual(snapshot(), linked);
    assert.equal(fs.lstatSync(broken + ".attempt").nlink, 2);
    checkSetAside(final);
    fs.unlinkSync(broken + ".attempt");
    fs.unlinkSync(broken + ".sqlite.tmp");
    const pending = snapshot();
    trace.phase("unproved-start");
    proof.mockClear();
    await restart();
    assert.ok(proof.mock.calls.some(([root]) => root === f.stateRoot));
    assert.deepEqual(snapshot(), pending);
    checkSetAside(final);
    trace.phase("clear-start");
    proof.mockReturnValue({ protected: "clear" });
    await restart();
    assert.equal(existsSync(final), false);
    assert.equal(existsSync(join(directory, note)), false);
    assert.deepEqual(readFileSync(stage), bytes);
    checkSetAside(stage);
  } finally {
    proof.mockRestore();
    await lifetime.close();
  }
}

async function freshStartupWarnings(workspace: string) {
  const { stderr } = await captureNode(["--import", testProcessImport(), "--input-type=module", "-e", `
    import { RuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.ts";
    import { initializeRegisteredPersonStores } from "./src/backend/app/composition/startup-person-stores.ts";
    import { manualClock } from "./src/rules/time/clock.ts";
    const lock = await RuntimeLifetimeLock.acquire(0);
    try { await initializeRegisteredPersonStores(process.argv[1], lock, { primaryDisplay: null }, manualClock(new Date(process.argv[2]))); }
    finally { await lock.close(); }
  `, workspace, clock.now().toISOString()], { env: credentialKeychainTestEnvironment(process.env), timeoutMs: 60_000 });
  return stderr.split("An unfinished backup file could not be identified.").length - 1;
}
export async function checkInterruptedBackup(f: Profile, id: string, scenario: "move" | "torn" | "missing" | "linked" | "linked move") {
  f.admission.release();
  f.machine.release();
  await f.closeController();
  const directory = join(f.stateRoot, "backups", "authority");
  const manifests = () => readdirSync(directory).filter(name => name.endsWith(".manifest.json")), previous = manifests();
  assert.equal(previous.length, 1);
  if (scenario === "linked move") return checkLinkedMove(f, directory, previous[0]);
  if (scenario === "move") return checkFinalMove(f, id, directory, previous[0]);
  const bytes = readFileSync(join(directory, previous[0]));
  await crashBackup(f.workspace, directory, "copy");
  const stage = readdirSync(directory).find(name => name.endsWith(".logs.tmp"));
  assert.ok(stage);
  const broken = join(directory, ".authority-00000000-0000-4000-8000-000000000000");
  if (scenario === "torn") writePrivateStage(broken + ".attempt", Buffer.from("{"));
  writePrivateStage(broken + ".sqlite.tmp", Buffer.from("keep"));
  if (scenario === "linked") fs.linkSync(broken + ".sqlite.tmp", broken + ".attempt");
  const warnings = vi.spyOn(process.stderr, "write");
  const restart = async (linked = scenario === "linked") => {
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    try {
      await startup.initializeRegisteredPersonStores(f.workspace, lifetime, { primaryDisplay: null }, clock);
      assert.deepEqual(manifests(), previous);
      assert.deepEqual(readFileSync(join(directory, previous[0])), bytes);
      assert.equal(existsSync(join(directory, stage)), false);
      assert.equal(readFileSync(broken + ".sqlite.tmp", "utf8"), "keep");
      if (linked) assert.equal(fs.lstatSync(broken + ".attempt").nlink, 2);
      assert.equal(warnings.mock.calls.filter(([message]) => String(message).includes("An unfinished backup file could not be identified.")).length, 1);
    } finally { await lifetime.close(); }
  };
  try {
    await restart();
    await restart();
    if (scenario === "linked") {
      assert.equal(existsSync(broken + ".reported"), false);
      assert.equal(await freshStartupWarnings(f.workspace), 1);
      assert.equal(existsSync(broken + ".reported"), false);
      assert.equal(fs.lstatSync(broken + ".attempt").nlink, 2);
      fs.unlinkSync(broken + ".attempt");
      await restart(false);
      assert.equal(readFileSync(broken + ".reported").length, 0);
      assert.equal(await freshStartupWarnings(f.workspace), 0);
      assert.equal(readFileSync(broken + ".sqlite.tmp", "utf8"), "keep");
    }
  } finally { warnings.mockRestore(); }
}

function countCustody() {
  const census = roots.windowsClosureCensus;
  const backendEntry = entry.backendEntry;
  const counts = { censuses: 0, readers: 0, compiles: 0, queries: 0 };
  const activity = channel("relay.windows.process-query");
  const observe = (event: unknown) => {
    if (event === "compiled") counts.compiles++;
    if (event === "query") counts.queries++;
  };
  const censuses = vi.spyOn(roots, "windowsClosureCensus").mockImplementation((...args) => {
    const check = census(...args);
    return pins => {
      counts.censuses++;
      check(pins);
    };
  });
  const readers = vi.spyOn(entry, "backendEntry").mockImplementation(module => {
    if (/\/windows-query-worker\.[jt]s$/u.test(String(module))) counts.readers++;
    return backendEntry(module);
  });
  activity.subscribe(observe);
  return { counts, [Symbol.dispose]() {
    activity.unsubscribe(observe);
    censuses.mockRestore();
    readers.mockRestore();
  } };
}

export async function checkBackupFailure(f: Profile, id: string, scenario: "close" | "retention" | "retry" | "identity" | "publish") {
  f.admission.release();
  f.machine.release();
  writePendingShutdownBackup(f.workspace, [id]);
  using custody = scenario === "retention" ? countCustody() : undefined;
  const warnings = vi.spyOn(process.stderr, "write");
  const retain = vi.spyOn(retention, "retainCleanShutdownBackups");
  const publish = windowsPaths.publishWindowsPrivateFile;
  const move = vi.spyOn(windowsPaths, "publishWindowsPrivateFile");
  if (scenario === "identity") move.mockImplementation((stage, target) => {
    publish(stage, target);
    if (target.endsWith(".manifest.json")) fs.renameSync(target, target + ".moved");
  });
  if (scenario === "publish") move.mockImplementationOnce(() => { throw new Error("publication failed"); });
  if (scenario === "retention" || scenario === "retry") retain.mockRejectedValueOnce(new Error("retention failed"));
  try {
    if (scenario === "close") {
      await f.closeController();
      await checkCloseFailure(f.workspace);
    } else if (scenario === "publish") {
      await assert.rejects(backupNotedPeopleAtCleanShutdown(f.workspace, f.lifetime, clock), { name: "AutomaticShutdownBackupError" });
      f.lifetime.assertHeld();
    } else {
      if (scenario === "retry") await initializeDashboard(f.workspace, () => f.lifetime, async () => ({ primaryDisplay: null }));
      else await backupNotedPeopleAtCleanShutdown(f.workspace, f.lifetime, clock);
      const made = scenario !== "identity";
      if (custody) {
        const { queries, ...calls } = custody.counts;
        assert.deepEqual(calls, { censuses: 7, readers: 1, compiles: 1 });
        assert.ok(queries >= 2 * calls.censuses);
      }
      assert.equal(readdirSync(join(f.stateRoot, "backups", "authority")).some(name => name.endsWith(".shutdown.sqlite.manifest.json")), made);
      assert.equal(warnings.mock.calls.some(([message]) => String(message).includes("Backup made. Clean-up is not finished.")), made);
      assert.equal(warnings.mock.calls.some(([message]) => String(message).includes("Backup could not be confirmed.")), !made);
    }
    assert.equal(warnings.mock.calls.some(([message]) => String(message).includes("Backup not made.")), false);
    assert.deepEqual(readPendingShutdownBackup(f.workspace), new Set([id]));
  } finally {
    move.mockRestore();
    retain.mockRestore();
    warnings.mockRestore();
  }
}
