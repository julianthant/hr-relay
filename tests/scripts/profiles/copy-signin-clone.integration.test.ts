import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, it, vi } from "vitest";
import { adoptDisposableCopy } from "../../../scripts/profiles/copy-signin-clone.js";
import { copyDisposableProfile, rebindControlWorkspace } from "../../../scripts/verify/prelogin-rehearsal.js";
import { runSecureEnvironmentBootstrap } from "../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { composeSelectedProfileStorage } from "../../../src/backend/app/composition/profile-runtime.js";
import * as launch from "../../../src/backend/app/config/launch-workspace.js";
import { createProfileSession } from "../../../src/backend/profiles/profile-session.js";
import { captureBuildId } from "../../../src/backend/runtime/build-id.js";
import type { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { startupStandingForProfile } from "../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../../src/backend/storage/sqlite/authority-repositories.js";
import type { ProfileRegistryDocument } from "../../../src/models/profiles/profile.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { createBoundProfileFixture } from "../../support/helpers/admission-fixture.js";
import { activeState, holdAdmission, queueCopiedRuns, saveSettings } from "../../support/helpers/backend/copied-profile-settings.js";
import { persistRegistry } from "../../support/helpers/backend/historical-profile.js";

const copy = vi.hoisted((): { workspace: string | undefined } => {
  process.env.RELAY_RUNTIME_PROFILE = "development";
  return { workspace: undefined };
});
const access = vi.hoisted(() => ({ directory: "", attempts: 0 }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const observed: Record<string, unknown> = {};
  const entries: [string, unknown][] = Object.entries(fs);
  for (const [name, operation] of entries) {
    if (!name.endsWith("Sync") || typeof operation !== "function") continue;
    observed[name] = new Proxy(operation, {
      apply(target, receiver, args: unknown[]): unknown {
        const directory = access.directory;
        if (directory && args.some(arg => typeof arg === "string" && (arg === directory || arg.startsWith(directory + sep)))) {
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
  const admission = machine.profiles.admitProfile(activeProfileId);
  try {
    const context = composeSelectedProfileStorage({ machineAdmission: machine, admission, clock: systemClock, hostFacts: { primaryDisplay: null },
      credentials: createCredentialStore({ admission, stateRoot: admission.stateRoot }) });
    context.sessionBackups.requestCancellation();
    context.database.close();
  } finally { admission.release(); }
}

function withPerson<Result>(machine: RuntimeAdmission, profileId: string, work: (person: RuntimeAdmission) => Result): Result {
  const person = machine.profiles.admitProfile(profileId);
  try { return work(person); }
  finally { person.release(); }
}

function readActive(machine: RuntimeAdmission, profileId: string) { return withPerson(machine, profileId, activeState); }

async function start(prepareCopySignin: ((machine: RuntimeAdmission) => void) | undefined, work: (machine: RuntimeAdmission) => void): Promise<void> {
  await runSecureEnvironmentBootstrap(["cli", "dashboard"], {
    acquireLifetimeLock: () => RuntimeLifetimeLock.acquire(0),
    installCrashHandlers: () => undefined,
    assertEnvironment: () => undefined,
    copySignin: { profile: "development",
      credentials() { throw new Error("UCPath credentials read while opening a copy"); },
      phone() { throw new Error("Duo approval while opening a copy"); } },
    ...(prepareCopySignin === undefined ? {} : { prepareCopySignin }),
    runCli: async machine => { work(machine); },
  });
}

function countAttempts(repositories: AuthorityRepositories, attempts: { inserts: number; activations: number }): AuthorityRepositories {
  const { configSnapshots, runtimeConfig } = repositories;
  return {
    ...repositories,
    configSnapshots: {
      ...configSnapshots,
      insert(input) {
        attempts.inserts++;
        return configSnapshots.insert(input);
      },
    },
    runtimeConfig: {
      ...runtimeConfig,
      activate(input) {
        attempts.activations++;
        return runtimeConfig.activate(input);
      },
    },
  };
}

function assertAdoptionAttempts(machine: RuntimeAdmission, expected: 0 | 1): void {
  const attempts = { inserts: 0, activations: 0 };
  const open = AuthorityDatabase.open.bind(AuthorityDatabase);
  using _opening = vi.spyOn(AuthorityDatabase, "open").mockImplementation((...args) => {
    const database = open(...args);
    const transaction = database.withAuthorityTransaction.bind(database);
    database.withAuthorityTransaction = work => transaction(repositories => work(countAttempts(repositories, attempts)));
    return database;
  });
  try { adoptDisposableCopy(machine); }
  finally { assert.deepEqual(attempts, { inserts: expected, activations: expected }); }
}

async function refuseLaunch(profileId: string, message: string): Promise<ReturnType<typeof readActive>> {
  let before: ReturnType<typeof readActive> | undefined, after: ReturnType<typeof readActive> | undefined, reached = false;
  await assert.rejects(start(machine => {
    const operations = machine.machine.readProfileOperations(), standing = startupStandingForProfile(machine.lifetime, profileId);
    before = readActive(machine, profileId);
    try { assertAdoptionAttempts(machine, 0); }
    finally {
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

async function refuseWithoutAccess(profileId: string, directory: string) {
  access.attempts = 0;
  access.directory = directory;
  try {
    return await refuseLaunch(profileId, "copy-signin-external-settings-path-refused");
  } finally {
    access.directory = "";
    assert.equal(access.attempts, 0);
  }
}

async function withStoppedCopy(work: (stopped: Readonly<{ profileId: string; root: string }>) => Promise<void>, hold: "shutdown" | "update" = "shutdown",
  paths?: (workspace: string) => Record<string, string>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-signin-copy-")));
  const host = process.platform === "win32" ? { platform: "win32", localAppData: root } as const : { platform: "darwin", homeDirectory: root } as const;
  const installed = launch.installedApplicationDataWorkspace(host, "development"), workspace = join(root, "copy");
  for (const directory of [installed, workspace]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const source = await createBoundProfileFixture({ workspace: installed });
  try {
    const { profileId } = source.admission.profileBinding;
    saveSettings(source.admission, paths?.(workspace) ?? {});
    queueCopiedRuns(source.admission);
    holdAdmission(source.admission, hold);
    await source.closeController();
    copyDisposableProfile(installed, workspace, "tracker");
    rebindControlWorkspace(workspace, workspace);
    captureBuildId();
    vi.spyOn(launch, "currentApplicationDataHostFacts").mockReturnValue(host);
    copy.workspace = workspace;
    await work({ profileId, root });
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

const savedPaths = ["reportsDir", "downloadsDir", "onboardingDocsDir", "i9CheckTrackerPath", "duoExtensionDir"] as const;
type SavedPath = typeof savedPaths[number];

const manifest = JSON.stringify({ manifest_version: 3, name: "synthetic" });

function outsideSettings(directory: string, keys: readonly SavedPath[]) {
  mkdirSync(directory, { mode: 0o700 });
  const paths: Partial<Record<SavedPath, string>> = {};
  for (const key of keys) {
    const target = join(directory, key === "i9CheckTrackerPath" ? "tracker.xlsx" : key);
    paths[key] = target;
    if (key === "i9CheckTrackerPath") writeFileSync(target, "original");
    else mkdirSync(target, { mode: 0o700 });
    if (key === "duoExtensionDir") {
      writeFileSync(join(target, "workflow-manifest.json"), manifest, { mode: 0o600 });
    }
  }
  return paths;
}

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

type Registry = ProfileRegistryDocument;
const other = (registry: Registry) => ({ ...registry.profiles[0], profileId: randomUUID() });
const ineligible: readonly (readonly [string, (registry: Registry) => Partial<Registry>, string])[] = [
  ["the selected person is one of two", registry => ({ profiles: [...registry.profiles, other(registry)] }), "PROFILE_MULTIPLE_PEOPLE"],
  ["two people are ready and none is selected", registry => ({ profiles: [other(registry), ...registry.profiles], activeProfileId: null }), "PROFILE_MULTIPLE_PEOPLE"],
  ["the selection names someone else", () => ({ activeProfileId: randomUUID() }), "PROFILE_TRANSITION_BLOCKED"],
  ["the only person was wiped", registry => ({ profiles: registry.profiles.map(row => ({ ...row, credentialState: "wiped" })) }), "PROFILE_AUTHORITY_UNAVAILABLE"],
];

function withRegistry(machine: RuntimeAdmission, change: (registry: Registry) => Partial<Registry>, work: () => void): void {
  const registry = machine.readProfileRegistry(), changed = { ...registry, ...change(registry) };
  persistRegistry(machine, changed);
  try {
    work();
    assert.deepEqual(machine.readProfileRegistry(), changed);
  } finally { persistRegistry(machine, registry); }
}

it.each(ineligible)("leaves the copy for the opener to refuse when %s", async (_case, change, code) => {
  await withStoppedCopy(async ({ profileId }) => {
    await start(undefined, machine => {
      const copied = readActive(machine, profileId);
      withRegistry(machine, change, () => {
        adoptDisposableCopy(machine);
        const session = createProfileSession({ admission: machine, machineRoot: machine.stateRoot });
        try {
          const opened = session.openInstallationPerson({ at: systemClock.now().toISOString(), createWorkspace: true });
          assert.equal(opened.state === "refused" && opened.code, code);
        } finally { session.close(); }
      });
      assert.deepEqual(readActive(machine, profileId), copied);
    });
  });
});

it("refuses a copy whose only person is not selected before the opener can select them", async () => {
  await withStoppedCopy(async ({ profileId }) => {
    await start(undefined, machine => {
      const copied = readActive(machine, profileId);
      withRegistry(machine, () => ({ activeProfileId: null }), () => {
        assert.throws(() => { adoptDisposableCopy(machine); }, { name: "CopySigninError", message: "copy-signin-owner-unselected" });
      });
      assert.deepEqual(readActive(machine, profileId), copied);
    });
  });
});

it("refuses to prepare an installation that is not the selected disposable copy", async () => {
  await withStoppedCopy(async ({ profileId }) => {
    await start(undefined, machine => {
      const copied = readActive(machine, profileId), selected = copy.workspace;
      copy.workspace = undefined;
      try { assert.throws(() => { adoptDisposableCopy(machine); }, { message: "copy-signin-disposable-replay-required" }); }
      finally { copy.workspace = selected; }
      assert.deepEqual(readActive(machine, profileId), copied);
    });
  });
});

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
