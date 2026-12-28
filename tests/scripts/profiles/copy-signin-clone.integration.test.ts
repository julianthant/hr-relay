import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { adoptDisposableCopy } from "../../../scripts/profiles/copy-signin-clone.js";
import { copyDisposableProfile, rebindControlWorkspace } from "../../../scripts/verify/prelogin-rehearsal.js";
import { runSecureEnvironmentBootstrap } from "../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { composeSelectedProfileStorage } from "../../../src/backend/app/composition/profile-runtime.js";
import * as launch from "../../../src/backend/app/config/launch-workspace.js";
import { captureBuildId } from "../../../src/backend/runtime/build-id.js";
import type { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { startupStandingForProfile } from "../../../src/backend/storage/maintenance/startup-person-stores.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { createBoundProfileFixture } from "../../support/helpers/admission-fixture.js";
import { activeState, holdAdmission, saveSettings } from "../../support/helpers/backend/copied-profile-settings.js";

const copy = vi.hoisted((): { workspace: string | undefined } => {
  process.env.RELAY_RUNTIME_PROFILE = "development";
  return { workspace: undefined };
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

function readActive(machine: RuntimeAdmission, profileId: string) {
  const person = machine.profiles.admitProfile(profileId);
  try { return activeState(person); }
  finally { person.release(); }
}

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

async function withStoppedCopy(work: (stopped: Readonly<{ profileId: string }>) => Promise<void>, hold: "shutdown" | "update" = "shutdown"): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-signin-copy-")));
  const host = process.platform === "win32" ? { platform: "win32", localAppData: root } as const : { platform: "darwin", homeDirectory: root } as const;
  const installed = launch.installedApplicationDataWorkspace(host, "development"), workspace = join(root, "copy");
  for (const directory of [installed, workspace]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const source = await createBoundProfileFixture({ workspace: installed });
  try {
    const { profileId } = source.admission.profileBinding;
    saveSettings(source.admission, {});
    holdAdmission(source.admission, hold);
    await source.closeController();
    copyDisposableProfile(installed, workspace, "tracker");
    rebindControlWorkspace(workspace, workspace);
    captureBuildId();
    vi.spyOn(launch, "currentApplicationDataHostFacts").mockReturnValue(host);
    copy.workspace = workspace;
    await work({ profileId });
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
      adoptDisposableCopy(machine);
    }, mount);

    await start(machine => {
      const settled = readActive(machine, profileId);
      adoptDisposableCopy(machine);
      assert.deepEqual(readActive(machine, profileId), settled);
    }, mount);
  });
});

it("stops the launch with the admission reason and keeps the copied hold", async () => {
  await withStoppedCopy(async ({ profileId }) => {
    let reached = false;
    await assert.rejects(start(adoptDisposableCopy, () => { reached = true; }), { name: "CopySigninError", message: "copy-signin-admission-held" });
    assert.equal(reached, false);
    await start(undefined, machine => {
      const { admission } = readActive(machine, profileId);
      assert.equal(admission.state === "draining" && admission.hold, "update");
    });
  }, "update");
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
