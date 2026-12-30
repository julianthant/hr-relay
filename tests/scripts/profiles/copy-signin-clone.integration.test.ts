import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { adoptDisposableCopy } from "../../../scripts/profiles/copy-signin-clone.js";
import { adoptCopiedBrowserRoot, rebaseUpgradedCopy } from "../../../scripts/verify/disposable-clone-settings.js";
import { copyDisposableProfile, rebindControlWorkspace } from "../../../scripts/verify/prelogin-rehearsal.js";
import { runSecureEnvironmentBootstrap } from "../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { composeSelectedProfileStorage } from "../../../src/backend/app/composition/profile-runtime.js";
import * as launch from "../../../src/backend/app/config/launch-workspace.js";
import { createProfileRegistry } from "../../../src/backend/profiles/registry.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../src/backend/storage/sqlite/migrations.js";
import { verifyStoppedBackupManifestAtPath } from "../../../src/backend/storage/sqlite/backup-service.js";
import { createProfileSession } from "../../../src/backend/profiles/profile-session.js";
import { profileBrowserClosure } from "../../../src/backend/runtime/browser/profile-browser-closure.js";
import { captureBuildId } from "../../../src/backend/runtime/build-id.js";
import type { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { startupStandingForProfile } from "../../../src/backend/storage/maintenance/startup-person-stores.js";
import { advanceStartupStanding } from "../../../src/backend/storage/maintenance/startup-standing.js";
import { upgradeProfileAtStartup } from "../../../src/backend/storage/maintenance/upgrade.js";
import { hostConfigFacts } from "../../../src/models/config/host-display.js";
import type { ProfileRegistryDocument as Registry } from "../../../src/models/profiles/profile.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { BOUND_FIXTURE_SIGN_IN, createBoundProfileFixture } from "../../support/helpers/admission-fixture.js";
import { activeState, assertSettingsWrites, browserRootGates, changeStanding, type Gate, holdAdmission, ineligible, syntheticManifest as manifest, outsideSettings, prepareSchema65, queueCopiedRuns,
  replaceUpgradeBackup, type SavedPath, savedPaths, saveSettings, staleBinding, upgradeBackup, withPerson } from "../../support/helpers/backend/copied-profile-settings.js";
import { persistRegistry, seedHistoricalProfile } from "../../support/helpers/backend/historical-profile.js";
import { storageTree } from "../../support/helpers/integration/storage-recovery-fixture.js";
const copy = vi.hoisted((): { workspace: string | undefined } => {
  process.env.RELAY_RUNTIME_PROFILE = "development";
  return { workspace: undefined };
});
const access = vi.hoisted(() => ({ directory: "", manifestPath: "", attempts: 0 }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const observed: Record<string, unknown> = {};
  const entries: [string, unknown][] = Object.entries(fs);
  for (const [name, operation] of entries) {
    if (!name.endsWith("Sync") || typeof operation !== "function") continue;
    observed[name] = new Proxy(operation, {
      apply(target, receiver, args: unknown[]): unknown {
        const directory = access.directory;
        if ((access.manifestPath && args.includes(access.manifestPath))
          || (directory && args.some(arg => typeof arg === "string" && (arg === directory || arg.startsWith(directory + sep))))) {
          access.attempts++;
          throw new Error("external copy target accessed");
        }
        const result: unknown = Reflect.apply(target, receiver, args);
        return result;
      },
    });
  }
  return { ...fs, ...observed };
});
vi.mock("../../../src/backend/app/config/runtime-isolation.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/backend/app/config/runtime-isolation.js")>();
  return { ...actual, get disposableProfileWorkspace() { return copy.workspace; },
    applicationDataWorkspace: (...input: Parameters<typeof actual.applicationDataWorkspace>) => copy.workspace ?? actual.applicationDataWorkspace(...input) };
});
const argv = [...process.argv];
afterEach(() => {
  copy.workspace = undefined;
  process.argv.splice(0, process.argv.length, ...argv);
  vi.restoreAllMocks();
});
function mount(machine: RuntimeAdmission): void {
  const { activeProfileId } = machine.readProfileRegistry();
  assert.ok(activeProfileId);
  withPerson(machine, activeProfileId, admission => {
    const context = composeSelectedProfileStorage({ machineAdmission: machine, admission, clock: systemClock, hostFacts: { primaryDisplay: null },
      credentials: createCredentialStore({ admission, stateRoot: admission.stateRoot }) });
    context.sessionBackups.requestCancellation();
    context.database.close();
  });
}
function readActive(machine: RuntimeAdmission, profileId: string) { return withPerson(machine, profileId, activeState); }
const start = (prepareCopySignin: ((machine: RuntimeAdmission) => void) | undefined, work: (machine: RuntimeAdmission) => void) =>
  runSecureEnvironmentBootstrap(["cli", "dashboard"], {
    acquireLifetimeLock: () => RuntimeLifetimeLock.acquire(0), installCrashHandlers: () => undefined, assertEnvironment: () => undefined,
    copySignin: { profile: "development",
      credentials() { throw new Error("UCPath credentials read while opening a copy"); },
      phone() { throw new Error("Duo approval while opening a copy"); } },
    ...(prepareCopySignin === undefined ? {} : { prepareCopySignin }),
    runCli: async machine => {
      work(machine);
      const { activeProfileId } = machine.readProfileRegistry();
      assert.ok(activeProfileId);
      using db = new DatabaseSync(join(machine.stateRoot, "profiles", activeProfileId, "state.db"), { readOnly: true });
      assert.deepEqual(db.prepare("SELECT id FROM write_intents").all(), []);
    },
  });
const assertAdoptionAttempts = (machine: RuntimeAdmission, expected: 0 | 1) => assertSettingsWrites(() => adoptDisposableCopy(machine), expected, 0);
async function refuseLaunch(profileId: string, message: string, prepare?: (machine: RuntimeAdmission) => () => void): Promise<ReturnType<typeof readActive>> {
  let before: ReturnType<typeof readActive> | undefined, after: ReturnType<typeof readActive> | undefined, reached = false;
  await assert.rejects(start(machine => {
    const operations = machine.machine.readProfileOperations(), standing = startupStandingForProfile(machine.lifetime, profileId);
    before = readActive(machine, profileId);
    const restore = prepare?.(machine);
    try { assertAdoptionAttempts(machine, 0); }
    finally {
      restore?.();
      after = readActive(machine, profileId);
      assert.deepEqual(machine.machine.readProfileOperations(), operations);
      assert.deepEqual(startupStandingForProfile(machine.lifetime, profileId), standing);
    }
  }, () => { reached = true; }), { name: "CopySigninError", message });
  assert.equal(reached, false);
  assert.ok(before && after);
  assert.deepEqual(after, before);
  assert.deepEqual(after.runs.map(run => [run.lifecycle.state, run.claimGeneration, run.pause?.state]).sort((left, right) => Number(right[2] !== undefined) - Number(left[2] !== undefined)),
    [["queued", 0, "paused"], ["queued", 0, undefined]]);
  return after;
}
async function withoutAccess<Result>(directory: string, work: () => Promise<Result>): Promise<Result> {
  access.attempts = 0;
  access.directory = directory;
  try { return await work(); }
  finally {
    access.directory = "";
    assert.equal(access.attempts, 0);
  }
}
const refuseWithoutAccess = (profileId: string, directory: string) => withoutAccess(directory, () => refuseLaunch(profileId, "copy-signin-external-settings-path-refused"));
const hostAt = (root: string) =>
  process.platform === "win32" ? { platform: "win32", localAppData: root } as const : { platform: "darwin", homeDirectory: root } as const;
type Source = Awaited<ReturnType<typeof createBoundProfileFixture>>;
async function withStoppedCopy(work: (stopped: Readonly<{ profileId: string; root: string; installed: string }>) => Promise<void>,
  hold: "shutdown" | "update" = "shutdown", paths?: (workspace: string) => Record<string, string>,
  prepare?: (source: Source) => void | Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-signin-copy-"))), host = hostAt(root);
  const installed = launch.installedApplicationDataWorkspace(host, "development"), workspace = join(root, "copy");
  for (const directory of [installed, workspace]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const source = await createBoundProfileFixture({ workspace: installed });
  try {
    const { profileId } = source.admission.profileBinding;
    saveSettings(source.admission, paths?.(workspace) ?? {});
    queueCopiedRuns(source.admission);
    holdAdmission(source.admission, hold);
    await prepare?.(source);
    await source.closeController();
    copyDisposableProfile(installed, workspace, "tracker");
    rebindControlWorkspace(workspace, workspace);
    captureBuildId();
    vi.spyOn(launch, "currentApplicationDataHostFacts").mockReturnValue(host);
    copy.workspace = workspace;
    await work({ profileId, root, installed });
  } finally {
    copy.workspace = undefined;
    await source.close();
    rmSync(root, { recursive: true, force: true });
  }
}
it("prepares a classified copy before the mount and leaves it alone on reopen", async () => {
  await withStoppedCopy(async ({ profileId }) => {
    await start(undefined, machine => { assert.throws(() => mount(machine), { code: "PROFILE_BROWSER_ROOT_REFUSED" }); });
    await start(machine => {
      assert.notEqual(startupStandingForProfile(machine.lifetime, profileId), undefined);
      assertAdoptionAttempts(machine, 1);
    }, mount);
    await start(machine => {
      const settled = readActive(machine, profileId);
      assertAdoptionAttempts(machine, 0);
      assert.deepEqual(readActive(machine, profileId), settled);
    }, mount);
  });
});
it("stops the first launch with the copied hold and queued work unchanged", async () => {
  await withStoppedCopy(async ({ profileId }) => {
    const { admission } = await refuseLaunch(profileId, "copy-signin-admission-held");
    assert.equal(admission.state === "draining" && admission.hold, "update");
  }, "update");
});
it.each(["update", "logout"] as const)("stops the reopen of an adjusted copy with a %s hold and queued work unchanged", async hold => {
  await withStoppedCopy(async ({ profileId }) => {
    await start(adoptDisposableCopy, machine => {
      mount(machine);
      withPerson(machine, profileId, person => { holdAdmission(person, hold); });
    });
    const { admission } = await refuseLaunch(profileId, "copy-signin-admission-held");
    assert.equal(admission.state === "draining" && admission.hold, hold);
  });
});
const overrides = [...savedPaths, "all"] as const;
const refusals = overrides.flatMap(key => ["first start", "reopen"].map(stage => ({ key, stage })));
it.each(refusals)("refuses external $key on $stage before activation or access to the target", async ({ key, stage }) => {
  const keys: readonly SavedPath[] = key === "all" ? savedPaths : [key];
  const prepare = (root: string) => outsideSettings(join(root, "copy-external"), keys);
  await withStoppedCopy(async ({ profileId, root }) => {
    const outside = join(root, "copy-external");
    if (stage === "reopen") {
      const paths = prepare(root);
      await start(adoptDisposableCopy, machine => {
        mount(machine);
        withPerson(machine, profileId, person => { saveSettings(person, paths); });
      });
    }
    const contents = () => readdirSync(outside, { recursive: true, encoding: "utf8" }).sort();
    const before = contents();
    const { saved, history } = await refuseWithoutAccess(profileId, outside);
    assert.ok(history?.command && history.audit);
    for (const name of keys) {
      assert.equal(saved.paths?.[name], join(outside, name === "i9CheckTrackerPath" ? "tracker.xlsx" : name));
    }
    assert.deepEqual(contents(), before);
    if (keys.includes("i9CheckTrackerPath")) assert.equal(readFileSync(join(outside, "tracker.xlsx"), "utf8"), "original");
    if (keys.includes("duoExtensionDir")) assert.equal(readFileSync(join(outside, "duoExtensionDir", "workflow-manifest.json"), "utf8"), manifest);
  }, "shutdown", stage === "first start" ? workspace => prepare(dirname(workspace)) : undefined);
});
function withRegistry(machine: RuntimeAdmission, change: (registry: Registry) => Partial<Registry>, work: () => void): void {
  const registry = machine.readProfileRegistry(), changed = { ...registry, ...change(registry) };
  persistRegistry(machine, changed);
  try {
    work();
    assert.deepEqual(machine.readProfileRegistry(), changed);
  } finally { persistRegistry(machine, registry); }
}
function assertOpenerRefusal(machine: RuntimeAdmission, code: string): void {
  const session = createProfileSession({ admission: machine, machineRoot: machine.stateRoot });
  try {
    const opened = session.openInstallationPerson({ at: systemClock.now().toISOString(), createWorkspace: true });
    assert.equal(opened.state === "refused" && opened.code, code);
  } finally { session.close(); }
}
const withUnchangedCopy = (work: (machine: RuntimeAdmission) => void) =>
  withStoppedCopy(({ profileId }) => start(undefined, machine => {
    const copied = readActive(machine, profileId);
    assertSettingsWrites(() => work(machine), 0, 0);
    assert.deepEqual(readActive(machine, profileId), copied);
  }));
it.each(ineligible)("leaves the copy for the opener to refuse when %s", (_case, change, code) =>
  withUnchangedCopy(machine => withRegistry(machine, change, () => {
    adoptDisposableCopy(machine);
    assertOpenerRefusal(machine, code);
  })));
it("refuses a copy whose only person is not selected before the opener can select them", () =>
  withUnchangedCopy(machine => withRegistry(machine, () => ({ activeProfileId: null }), () => {
    assert.throws(() => { adoptDisposableCopy(machine); }, { name: "CopySigninError", message: "copy-signin-owner-unselected" });
  })));
it("refuses to prepare an installation that is not the selected disposable copy", () => withUnchangedCopy(machine => {
  const selected = copy.workspace;
  copy.workspace = undefined;
  try { assert.throws(() => { adoptDisposableCopy(machine); }, { message: "copy-signin-disposable-replay-required" }); }
  finally { copy.workspace = selected; }
}));
it.each([false, true])("stops before CLI with an empty registry and pending workspace setup %s", async pending => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "relay-empty-copy-")));
  copy.workspace = workspace;
  try {
    captureBuildId();
    let reached = false;
    await assert.rejects(start(machine => {
      const registry = machine.readProfileRegistry(), profiles = join(machine.stateRoot, "profiles");
      assert.deepEqual(registry.profiles, []);
      if (pending) machine.machine.beginProfileSignUp({
        workspace: true, createdAt: IsoInstantSchema.parse(systemClock.now().toISOString()), commandFingerprint: "a".repeat(64),
      });
      const operations = machine.machine.readProfileOperations();
      assert.equal(operations.length, pending ? 1 : 0);
      const roots = () => existsSync(profiles) ? readdirSync(profiles) : undefined;
      const before = roots();
      try { adoptDisposableCopy(machine); }
      finally {
        assert.deepEqual(machine.readProfileRegistry(), registry);
        assert.deepEqual(machine.machine.readProfileOperations(), operations);
        assert.deepEqual(roots(), before);
      }
    }, () => { reached = true; }), { name: "CopySigninError", message: "copy-signin-owner-unselected" });
    assert.equal(reached, false);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});
it.each(["first start", "reopen"])("refuses a linked downloads folder on %s without changing the copy", async stage => {
  await withStoppedCopy(async ({ profileId, root }) => {
    const downloads = join(root, "copy", "downloads"), outside = join(root, "outside");
    mkdirSync(downloads, { mode: 0o700 });
    mkdirSync(outside, { mode: 0o700 });
    if (stage === "reopen") await start(adoptDisposableCopy, mount);
    rmSync(downloads, { recursive: true });
    symlinkSync(outside, downloads, "junction");
    const { saved } = await refuseLaunch(profileId, "copy-signin-external-settings-path-refused");
    assert.equal(saved.paths?.downloadsDir, downloads);
    assert.deepEqual(readdirSync(outside), []);
  }, "shutdown", workspace => ({ downloadsDir: join(workspace, "downloads") }));
});
it("refuses a linked parent of a missing reports folder on reopen", async () => {
  await withStoppedCopy(async ({ profileId, root }) => {
    const parent = join(root, "copy", "output");
    await start(adoptDisposableCopy, mount);
    assert.equal(existsSync(parent), false);
    const outside = join(root, "outside");
    mkdirSync(outside, { mode: 0o700 });
    symlinkSync(outside, parent, "junction");
    const { saved } = await refuseLaunch(profileId, "copy-signin-external-settings-path-refused");
    assert.equal(saved.paths?.reportsDir, join(parent, "reports"));
    assert.equal(existsSync(join(outside, "reports")), false);
  }, "shutdown", workspace => ({ reportsDir: join(workspace, "output", "reports") }));
});
it.each(["symbolic", "hard"])("allows a regular tracker then refuses its replacement by a %s link without changing saved evidence", async kind => {
  await withStoppedCopy(async ({ profileId, root }) => {
    const tracker = join(root, "copy", "tracker.xlsx"), outside = join(root, "original.xlsx");
    writeFileSync(tracker, "copy");
    await start(adoptDisposableCopy, mount);
    writeFileSync(outside, "original");
    rmSync(tracker);
    if (kind === "hard") linkSync(outside, tracker);
    else symlinkSync(outside, tracker, "file");
    const { saved } = await refuseLaunch(profileId, "copy-signin-external-settings-path-refused");
    assert.equal(saved.paths?.i9CheckTrackerPath, tracker);
    assert.equal(readFileSync(outside, "utf8"), "original");
  }, "shutdown", workspace => ({ i9CheckTrackerPath: join(workspace, "tracker.xlsx") }));
});
it("refuses a noncanonical saved path before first activation", async () => {
  const reports = (workspace: string) => [workspace, "output", "..", "reports"].join(sep);
  await withStoppedCopy(async ({ profileId, root }) => {
    const { saved } = await refuseLaunch(profileId, "copy-signin-external-settings-path-refused");
    assert.equal(saved.paths?.reportsDir, reports(join(root, "copy")));
  }, "shutdown", workspace => ({ reportsDir: reports(workspace) }));
});
function execute(path: string, sql: string): void {
  using database = new DatabaseSync(path);
  database.exec(sql);
}
const restoreSchema65 = (source: Source) => prepareSchema65(source, execute);
async function upgradeSource(source: Source): Promise<void> {
  restoreSchema65(source);
  const report = await upgradeProfileAtStartup(profileBrowserClosure, source.machine, source.admission.profileBinding.profileId,
    { hostFacts: { primaryDisplay: null }, clock: systemClock });
  assert.equal(report.state, "upgraded");
}
const copyTarget = (person: RuntimeAdmission, root: string) => ({
  person, workspace: join(root, "copy"), sourceWorkspace: launch.installedApplicationDataWorkspace(hostAt(root), "development"), host: hostConfigFacts({}), owner: "copy-signin",
});
function assertUnpreparedRefusal(machine: RuntimeAdmission, profileId: string, root: string): void {
  withPerson(machine, profileId, person => {
    const target = copyTarget(person, root);
    const adopt = () => adoptCopiedBrowserRoot(target);
    assertSettingsWrites(() => assert.throws(adopt, { message: "copy-signin-external-settings-path-refused" }), 0, 0);
  });
}
const outsideReports = (workspace: string) => outsideSettings(join(dirname(workspace), "copy-external"), ["reportsDir"]);
it("upgrades a cold copy with two registered owners and refuses selection at the opener", async () => {
  let original: ReturnType<typeof activeState>, registry: Registry, upgraded: ReturnType<typeof activeState>;
  await withStoppedCopy(async ({ profileId, root, installed }) => {
    const source = storageTree(installed), outside = join(root, "copy-external");
    await withoutAccess(outside, () => start(machine => {
      assert.deepEqual(machine.readProfileRegistry(), registry);
      upgraded = readActive(machine, profileId);
      const record = upgraded.upgrades.at(-1), { manifestPath } = upgradeBackup(machine, profileId);
      assert.ok(record?.phase === "settled" && record.backup.manifestPath === manifestPath);
      assert.equal(withPerson(machine, profileId, person => verifyStoppedBackupManifestAtPath(person, manifestPath)).manifest.sha256, record.backup.sha256);
      assert.equal(upgraded.saved.paths?.reportsDir, join(outside, "reportsDir"));
      assert.deepEqual(upgraded.admission, original.admission);
      assert.deepEqual(upgraded.runs, original.runs);
      assertAdoptionAttempts(machine, 0);
    }, machine => {
      assertOpenerRefusal(machine, "PROFILE_MULTIPLE_PEOPLE");
      assert.deepEqual(machine.readProfileRegistry(), registry);
      assert.deepEqual(readActive(machine, profileId), upgraded);
      for (const row of registry.profiles) {
        assert.equal(startupStandingForProfile(machine.lifetime, row.profileId)?.standing, "open");
        using db = new DatabaseSync(join(machine.stateRoot, "profiles", row.profileId, "state.db"), { readOnly: true });
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, CURRENT_AUTHORITY_SCHEMA_VERSION);
        assert.deepEqual(db.prepare("SELECT id FROM write_intents").all(), []);
        assert.deepEqual(db.prepare("SELECT claim_generation FROM runs WHERE claim_generation <> 0 OR owner_worker_id IS NOT NULL").all(), []);
      }
    }));
    assert.deepEqual(storageTree(installed), source);
  }, "shutdown", outsideReports, async source => {
    const profiles = createProfileRegistry(source.machine), first = source.admission.profileBinding.profileId;
    original = activeState(source.admission);
    assert.equal(original.admission.state === "draining" && original.admission.hold, "shutdown");
    assert.equal(original.runs.length, 2);
    restoreSchema65(source);
    profiles.advanceSession(null);
    await seedHistoricalProfile(source.machine, { ...BOUND_FIXTURE_SIGN_IN, firstName: "Other", lastName: "Fixture",
      email: `second-${BOUND_FIXTURE_SIGN_IN.email}`, createdAt: "2026-10-02T12:00:00.000Z" }, "ready");
    profiles.advanceSession(first);
    registry = profiles.read();
    assert.equal(registry.profiles.length, 2);
    assert.equal(registry.activeProfileId, first);
  });
});
it("clears outside saved paths once after the copy's own upgrade and leaves the source alone", async () => {
  const keys = savedPaths.filter(key => key !== "downloadsDir");
  await withStoppedCopy(async ({ profileId, root, installed }) => {
    const outside = join(root, "copy-external"), workspace = join(root, "copy");
    const source = storageTree(installed), external = storageTree(outside);
    await withoutAccess(outside, async () => {
      await start(machine => {
        const { manifestPath } = upgradeBackup(machine, profileId), backup = storageTree(dirname(manifestPath));
        const before = readActive(machine, profileId), record = before.upgrades.at(-1);
        assert.equal(startupStandingForProfile(machine.lifetime, profileId)?.standing, "open");
        assert.ok(record?.phase === "settled" && record.backup.manifestPath === manifestPath);
        assert.equal(before.saved.paths?.reportsDir, join(outside, "reportsDir"));
        assertUnpreparedRefusal(machine, profileId, root);
        assert.deepEqual(readActive(machine, profileId), before);
        assert.deepEqual(storageTree(dirname(manifestPath)), backup);
        assertSettingsWrites(() => adoptDisposableCopy(machine), 2, 1);
        const after = readActive(machine, profileId);
        assert.deepEqual(after.saved.paths, { downloadsDir: join(workspace, "kept") });
        for (const key of ["reportsDir", "downloadsDir", "onboardingDocsDir", "i9CheckTrackerPath", "browserProfileRoot"] as const) {
          assert.ok(after.paths[key].startsWith(workspace + sep));
        }
        assert.ok(after.history?.command && after.history.audit);
        assert.notEqual(after.history.current.commandId, before.history?.current.commandId);
        assert.deepEqual(after.runs, before.runs);
      }, mount);
      await start(machine => {
        const settled = readActive(machine, profileId);
        assertAdoptionAttempts(machine, 0);
        assert.deepEqual(readActive(machine, profileId), settled);
      }, mount);
    });
    assert.deepEqual(storageTree(installed), source);
    assert.deepEqual(storageTree(outside), external);
  }, "shutdown", workspace => ({ ...outsideSettings(join(dirname(workspace), "copy-external"), keys), downloadsDir: join(workspace, "kept") }), restoreSchema65);
});
it("resets external downloads once after stopping between upgrade and adoption", async () => {
  let original: ReturnType<typeof activeState> | undefined;
  await withStoppedCopy(async ({ profileId, root, installed }) => {
    const outside = join(root, "copy-external"), downloads = join(outside, "downloadsDir");
    writeFileSync(join(downloads, "original"), "untouched");
    const source = storageTree(installed), external = storageTree(outside);
    let stopped: typeof original, adopted: typeof original, backup: ReturnType<typeof storageTree> | undefined;
    for (const stage of ["upgrade", "adopt", "reopen"]) {
      await withoutAccess(outside, () => start(machine => {
        const before = withPerson(machine, profileId, person => activeState(person, undefined, "restart")), directory = dirname(upgradeBackup(machine, profileId).manifestPath);
        if (stage === "upgrade") {
          assert.ok(original);
          assert.equal(before.saved.paths?.downloadsDir, downloads);
          assert.deepEqual(before.runs, original.runs);
          assert.deepEqual(before.history, original.history);
          assert.equal(before.upgrades.at(-1)?.phase, "settled");
          stopped = before;
          backup = storageTree(directory);
          return;
        }
        assert.ok(stopped?.history?.command && stopped.history.audit);
        assert.deepEqual(before, stage === "adopt" ? stopped : adopted);
        assert.deepEqual(storageTree(directory), backup);
        if (stage === "adopt") assertSettingsWrites(() => adoptDisposableCopy(machine), 2, 1);
        else assertAdoptionAttempts(machine, 0);
        mount(machine);
        const history = stopped.history, after = withPerson(machine, profileId, person => activeState(person, history, "restart"));
        assert.equal(after.saved.paths?.downloadsDir, undefined);
        assert.equal(after.paths.downloadsDir, join(machine.stateRoot, "profiles", profileId, "files", "downloads"));
        assert.equal(after.revision, stopped.revision + 1);
        assert.ok(after.history?.command && after.history.audit);
        assert.notEqual(after.history.current.commandId, history.current.commandId);
        assert.deepEqual(after.runs, stopped.runs);
        assert.deepEqual(after.upgrades, stopped.upgrades);
        if (stage === "adopt") adopted = after;
        else assert.deepEqual(after, adopted);
        assert.deepEqual(storageTree(directory), backup);
      }, () => undefined));
      assert.deepEqual(storageTree(installed), source);
      assert.deepEqual(storageTree(outside), external);
    }
    assert.ok(adopted);
  }, "shutdown", workspace => outsideSettings(join(dirname(workspace), "copy-external"), ["downloadsDir"]), source => {
    original = activeState(source.admission);
    restoreSchema65(source);
  });
});
it.each(["revision", "fingerprint", "pending restart"] as const)("preserves outside paths on an upgraded copy with stale settings (%s)", async field => {
  await withStoppedCopy(({ profileId, root }) => withoutAccess(join(root, "copy-external"), () => start(machine => {
    withPerson(machine, profileId, person => staleBinding(person, field));
    const before = readActive(machine, profileId);
    assert.equal(before.saved.paths?.reportsDir, join(root, "copy-external", "reportsDir"));
    assert.throws(() => assertAdoptionAttempts(machine, 0), { name: "RuntimeSettingsRestartRequiredError" });
    assert.deepEqual(readActive(machine, profileId), before);
  }, () => undefined)), "shutdown", outsideReports, restoreSchema65);
});
const gates: readonly Gate[] = [...browserRootGates,
  { when: "the active browser folder is not the installed one", refusal: "copy-signin-external-settings-path-refused", close({ root }) {
    vi.mocked(launch.currentApplicationDataHostFacts).mockReturnValueOnce(hostAt(join(root, "other")));
    return () => undefined;
  } },
  { when: "startup has not checked the person", refusal: "copy-signin-external-settings-path-refused",
    close: changeStanding((standings, profileId) => { standings.delete(profileId); }) },
  { when: "startup holds the person", refusal: undefined, close: changeStanding((standings, profileId) => {
    advanceStartupStanding(standings, profileId, { type: "step-failed", step: "crash-recovery", code: "PROFILE_STARTUP_CONVERSION_REFUSED", cause: new Error("synthetic") });
  }) },
  { when: "the upgrade backup manifest is missing", refusal: "copy-signin-upgrade-backup-unverified", close({ machine, profileId }) {
    const { manifestPath } = upgradeBackup(machine, profileId), aside = `${manifestPath}.aside`;
    renameSync(manifestPath, aside);
    return () => { renameSync(aside, manifestPath); };
  } },
  { when: "the upgrade backup directory links outside the copy", refusal: "copy-signin-upgrade-backup-unverified", close({ machine, profileId, root }) {
    const { manifestPath } = upgradeBackup(machine, profileId);
    const directory = dirname(manifestPath), target = join(root, "linked-backups");
    renameSync(directory, target);
    symlinkSync(target, directory, "junction");
    access.manifestPath = manifestPath;
    return () => {
      access.manifestPath = "";
      rmSync(directory);
      renameSync(target, directory);
    };
  } },
  ...[false, true].map<Gate>(truncate => ({
    when: truncate ? "the upgrade backup is empty" : "the upgrade backup has changed",
    refusal: "copy-signin-upgrade-backup-unverified", close({ machine, profileId }) {
      const { backupPath } = upgradeBackup(machine, profileId), original = readFileSync(backupPath), changed = truncate ? Buffer.alloc(0) : Buffer.from(original);
      if (!truncate) changed[changed.length - 1] ^= 1;
      writeFileSync(backupPath, changed);
      return () => { writeFileSync(backupPath, original); };
    } })),
  { when: "a valid backup differs from the recorded upgrade digest", refusal: "copy-signin-upgrade-backup-unverified", close({ machine, profileId, root }) {
    return withPerson(machine, profileId, person => {
      const restore = replaceUpgradeBackup(person, execute), target = copyTarget(person, root);
      const before = activeState(person);
      assert.throws(() => assertSettingsWrites(() => rebaseUpgradedCopy(target), 0, 0), (error: unknown) =>
        error instanceof Error && error.message === "copy-signin-upgrade-backup-unverified" && error.cause instanceof Error && error.cause.message === "copy-upgrade-backup-mismatch");
      assert.deepEqual(activeState(person), before);
      return restore;
    });
  } },
  { when: "a saved folder inside the copy is linked", refusal: "copy-signin-external-settings-path-refused", close({ root }) {
    const kept = join(root, "copy", "kept"), target = join(root, "linked");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, kept, "junction");
    return () => { rmSync(kept); };
  } },
  ...["symbolic", "hard"].map<Gate>(kind => ({
    when: `the kept tracker becomes a ${kind} link`, tracker: true, refusal: "copy-signin-external-settings-path-refused", close({ root }) {
      const path = join(root, "copy", "tracker.xlsx"), original = join(root, "original.xlsx");
      renameSync(path, original);
      if (kind === "hard") linkSync(original, path);
      else symlinkSync(original, path, "file");
      return () => {
        rmSync(path);
        renameSync(original, path);
      };
    } })),
];
it.each(gates)("changes nothing on an upgraded copy while $when", async ({ refusal, close, tracker = false }) => {
  await withStoppedCopy(async ({ profileId, root }) => {
    const workspace = join(root, "copy"), path = join(workspace, "tracker.xlsx");
    const kept = { downloadsDir: join(workspace, "kept"), ...(tracker && { i9CheckTrackerPath: path }) };
    if (tracker) writeFileSync(path, "copy");
    await withoutAccess(join(root, "copy-external"), () => start(machine => {
      const before = readActive(machine, profileId);
      assert.deepEqual(before.saved.paths, { ...kept, reportsDir: join(root, "copy-external", "reportsDir") });
      const reopen = close({ machine, profileId, root });
      try {
        const attempt = () => { assertAdoptionAttempts(machine, 0); };
        if (refusal === undefined) attempt();
        else assert.throws(attempt, { name: "CopySigninError", message: refusal });
      } finally { reopen(); }
      assert.deepEqual(readActive(machine, profileId), before);
      assertSettingsWrites(() => adoptDisposableCopy(machine), 2, 1);
      assert.deepEqual(readActive(machine, profileId).saved.paths, kept);
      if (tracker) assert.equal(readFileSync(path, "utf8"), "copy");
    }, () => undefined));
  }, "shutdown", workspace => ({ ...outsideReports(workspace), downloadsDir: join(workspace, "kept"), ...(tracker && { i9CheckTrackerPath: join(workspace, "tracker.xlsx") }) }), restoreSchema65);
});
it("refuses an outside path saved after an upgraded copy was cleared", async () => {
  await withStoppedCopy(async ({ profileId, root }) => {
    const later = join(root, "later-external"), paths = outsideSettings(later, ["reportsDir"]);
    await start(adoptDisposableCopy, machine => {
      mount(machine);
      withPerson(machine, profileId, person => { saveSettings(person, paths); });
    });
    const { saved } = await refuseWithoutAccess(profileId, later);
    assert.equal(saved.paths?.reportsDir, paths.reportsDir);
  }, "shutdown", outsideReports, restoreSchema65);
});
it("refuses an outside path when the source ran the upgrade, without reading the source's backup", async () => {
  await withStoppedCopy(async ({ profileId, root, installed }) => {
    const backups = join(installed, ".tracker", "data", "profiles", profileId, "backups", "authority");
    assert.equal(readdirSync(backups).filter(name => name.endsWith(".manifest.json")).length, 1);
    const { saved } = await refuseWithoutAccess(profileId, backups);
    assert.equal(saved.paths?.reportsDir, join(root, "copy-external", "reportsDir"));
  }, "shutdown", outsideReports, upgradeSource);
});
it("keeps an update hold and outside path on an upgraded copy", async () => {
  await withStoppedCopy(async ({ profileId, root }) => {
    const outside = join(root, "copy-external");
    for (const missing of [false, true]) {
      const prepare = (machine: RuntimeAdmission) => {
        assert.equal(startupStandingForProfile(machine.lifetime, profileId)?.standing, "open");
        const { manifestPath } = upgradeBackup(machine, profileId), aside = `${manifestPath}.aside`;
        if (missing) renameSync(manifestPath, aside);
        access.manifestPath = manifestPath;
        return () => {
          access.manifestPath = "";
          if (missing) renameSync(aside, manifestPath);
        };
      };
      const { admission, saved } = await withoutAccess(outside, () => refuseLaunch(profileId, "copy-signin-admission-held", prepare));
      assert.equal(admission.state === "draining" && admission.hold, "update");
      assert.equal(saved.paths?.reportsDir, join(outside, "reportsDir"));
    }
  }, "update", outsideReports, restoreSchema65);
});
