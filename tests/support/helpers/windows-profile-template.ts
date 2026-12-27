import assert from "node:assert/strict";
import { cpSync, lstatSync, renameSync, rmSync } from "node:fs";
import { afterAll, afterEach, beforeAll } from "vitest";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { withOperationProof } from "../../../src/backend/storage/configuration/credential-safe-file.js";
import { createPrivateDirectory } from "../../../src/backend/storage/private-path.js";
import type { Clock } from "../../../src/rules/time/clock.js";
import { createBoundProfileFixture, registerBoundProfile, unregisterBoundProfile } from "./admission-fixture.js";
import { publishWindowsSeed } from "./fixture-onboarding.js";

function removeCopy(workspace: string) {
  rmSync(workspace, { recursive: true });
  assert.equal(lstatSync(workspace, { throwIfNoEntry: false }), undefined);
}

type Seed = Awaited<ReturnType<typeof createBoundProfileFixture>>;

export function useWindowsProfileTemplate(clock: Clock) {
  let seed: Seed;
  let profileId: string;
  let template: string;
  let released: Promise<void> | undefined;
  let failed = false;
  function assertReusable() {
    if (failed) throw new Error("windows-profile-cleanup-failed");
  }
  beforeAll(async () => {
    seed = await createBoundProfileFixture({ pending: "onboarding" });
  });
  beforeAll(async () => {
    profileId = await withOperationProof(() => publishWindowsSeed(seed, clock));
    const registry = seed.machine.readProfileRegistry();
    assert.equal(registry.activeProfileId, profileId);
    const row = registry.profiles.find(profile => profile.profileId === profileId);
    assert.equal(row?.lifecycle, "ready");
    assert.equal(row?.credentialState, "saved");
    assert.equal(row?.duoState, "ready");
    assert.ok(row?.registration.onboardingCompletion);
    assert.deepEqual(seed.machine.machine.readProfileOperations(), []);
    await seed.closeController();
    const destination = `${seed.workspace}.ready`;
    renameSync(seed.workspace, destination);
    template = destination;
  });
  afterEach(async () => {
    while (released) await released;
    assertReusable();
  });
  afterAll(async () => {
    while (released) await released;
    if (template) removeCopy(template);
    else await seed?.close();
  });
  return {
    get profileId() { return profileId; },
    async openProfile(held?: RuntimeLifetimeLock) {
      while (released) await released;
      assertReusable();
      const done = Promise.withResolvers<void>();
      released = done.promise;
      return openCopy({ seed, profileId, template, held }, reusable => {
        failed = !reusable;
        released = undefined;
        done.resolve();
      });
    },
  };
}

export type WindowsProfileCopy = Awaited<ReturnType<typeof openCopy>>;

async function openCopy({ seed, profileId, template, held }: {
  seed: Seed; profileId: string; template: string; held: RuntimeLifetimeLock | undefined;
}, release: (reusable: boolean) => void) {
  const { workspace, stateRoot, path } = seed;
  let removed = false, closed = false;
  await using files = new AsyncDisposableStack();
  files.defer(() => release(removed && closed));
  createPrivateDirectory(workspace, { mode: 0o700 });
  files.defer(() => {
    removeCopy(workspace);
    removed = true;
  });
  const setup = new AsyncDisposableStack();
  let closing: Promise<void> | undefined;
  function closeController() {
    return closing ??= setup.disposeAsync().then(() => { closed = true; });
  }
  files.defer(closeController);
  cpSync(template, workspace, { recursive: true });
  const lifetime = held ?? await RuntimeLifetimeLock.acquire(0);
  if (!held) setup.defer(() => lifetime.close());
  const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  setup.defer(() => machine.release());
  const admission = machine.profiles.admitProfile(profileId);
  setup.defer(() => admission.release());
  assert.equal(admission.stateRoot, stateRoot);
  registerBoundProfile(admission, machine);
  setup.defer(() => unregisterBoundProfile(admission));
  const cleanup = files.move();
  return { workspace, stateRoot, path, lifetime, machine, admission,
    closeController,
    [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
  };
}
