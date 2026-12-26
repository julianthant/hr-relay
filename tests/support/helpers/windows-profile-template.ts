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

export function useWindowsProfileTemplate(clock: Clock) {
  let seed: Awaited<ReturnType<typeof createBoundProfileFixture>>;
  let profileId: string;
  let template: string;
  let released = Promise.resolve();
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
  afterEach(() => released);
  afterAll(async () => {
    await released;
    if (template) removeCopy(template);
    else await seed?.close();
  });
  return {
    get profileId() { return profileId; },
    async openProfile(held?: RuntimeLifetimeLock) {
      await released;
      const done = Promise.withResolvers<void>();
      released = done.promise;
      await using files = new AsyncDisposableStack();
      files.defer(() => done.resolve());
      createPrivateDirectory(seed.workspace, { mode: 0o700 });
      files.defer(() => removeCopy(seed.workspace));
      cpSync(template, seed.workspace, { recursive: true });
      return await admitCopy(seed, profileId, files, held);
    },
  };
}

export type WindowsProfileCopy = Awaited<ReturnType<typeof admitCopy>>;

async function admitCopy(seed: Awaited<ReturnType<typeof createBoundProfileFixture>>, profileId: string,
  files: AsyncDisposableStack, held?: RuntimeLifetimeLock) {
  const { workspace, stateRoot, path } = seed;
  await using setup = new AsyncDisposableStack();
  const lifetime = held ?? await RuntimeLifetimeLock.acquire(0);
  if (!held) setup.defer(() => lifetime.close());
  const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  setup.defer(() => machine.release());
  const admission = machine.profiles.admitProfile(profileId);
  setup.defer(() => admission.release());
  assert.equal(admission.stateRoot, stateRoot);
  registerBoundProfile(admission, machine);
  setup.defer(() => unregisterBoundProfile(admission));
  const controller = files.use(setup.move());
  const cleanup = files.move();
  return { workspace, stateRoot, path, lifetime, machine, admission,
    closeController: () => controller.disposeAsync(),
    [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
  };
}
