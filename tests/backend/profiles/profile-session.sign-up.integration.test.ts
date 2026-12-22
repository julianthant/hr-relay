import { createProfileRegistry } from "../../../src/backend/profiles/registry.js";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { publicProfileShellFixture } from "../../support/helpers/backend/public-profile-shell.js";
import { storageTree } from "../../support/helpers/integration/storage-recovery-fixture.js";
import { createSyntheticProfileSession } from "../../support/helpers/fixture-onboarding.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, onTestFinished } from "vitest";
import { BOUND_FIXTURE_SIGN_IN, finishProfileOnboarding, readyProfileOnboarding, syntheticOnboardingDuo, withFixtureUcpath } from "../../support/helpers/admission-fixture.js";
import { createProfileSessionWorld } from "../../support/helpers/backend/profile-session-world.js";

it.each(["Finish", "Cancel"] as const)("keeps sign-up unpublished and preserves its draft while %s waits for browser closure", async action => {
  const closing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const world = await createProfileSessionWorld();
  onTestFinished(() => {
    release.resolve();
    return world.close();
  });
  const session = world.open({ onboardingDuo: {
    ...syntheticOnboardingDuo(),
    async closeBrowser() {
      closing.resolve();
      await release.promise;
      return { state: "closed" };
    },
  } });
  const at = "2026-11-01T12:00:00.000Z";
  const draft = session.signUp(withFixtureUcpath({ ...BOUND_FIXTURE_SIGN_IN, firstName: "Fixture", lastName: "Operator", createdAt: at }));
  assert.equal(draft.state, "onboarding");
  const { token, operationId, profileId } = draft;
  const ready = await readyProfileOnboarding(session, draft);
  assert.equal(ready.state, "onboarding");
  assert.equal(ready.step, "ready");
  await session.showOnboardingBrowser(token, operationId);
  const selection = world.machine.readProfileRegistry();
  const credentials = world.credentialBytes(profileId);
  const operation = action === "Finish" ? session.completeOnboarding(token, operationId) : session.cancelOnboarding(token, operationId);
  try {
    await Promise.race([closing.promise, operation.then(() => { throw new Error("sign-up settled before the setup browser closed"); })]);
    assert.equal(selection.activeProfileId, null);
    assert.deepEqual(world.machine.readProfileRegistry(), selection);
    assert.deepEqual(world.credentialBytes(profileId), credentials);
    assert.equal(session.readOnboarding(token, operationId).profileId, profileId);
    assert.equal(session.openInstallationPerson({ at }).state, "refused");
    assert.deepEqual(world.machine.readProfileRegistry(), selection);
  } finally {
    release.resolve();
    await operation;
  }
  const result = await operation;
  if (action === "Finish") {
    assert.equal(result.state, "active");
    assert.equal(result.profileId, profileId);
    assert.equal(world.machine.readProfileRegistry().activeProfileId, profileId);
    assert.deepEqual(await session.completeOnboarding(token, operationId), result);
  } else {
    assert.deepEqual(result, { state: "signed-out" });
    assert.throws(() => session.readOnboarding(token, operationId), { code: "PROFILE_SESSION_STALE" });
    assert.deepEqual(world.machine.readProfileRegistry().profiles, []);
  }
});

it("recovers an interrupted setup cancellation without creating a verifier and allows a fresh setup", async () => {
  const world = await createProfileSessionWorld();
  onTestFinished(world.close);
  const fields = { firstName: "Fixture", lastName: "Operator", createdAt: "2026-11-01T12:00:00.000Z",
    ucpathUsername: BOUND_FIXTURE_SIGN_IN.email, ucpathPassword: BOUND_FIXTURE_SIGN_IN.password };
  const original = false, first = world.open();
  const draft = first.signUp(fields);
  assert.ok(draft.state === "onboarding");
  const [operation] = world.machine.machine.readProfileOperations();
  assert.ok(operation?.kind === "sign-up" && operation.onboarding !== undefined);
  world.machine.machine.publishProfileOperation({ ...operation, onboarding: { ...operation.onboarding,
    abort: { operationId: randomUUID(), generation: operation.credentials.generation + 1 } } });
  await first.close();
  const next = world.open();
  await next.recoverOnboarding();
  assert.deepEqual(world.machine.readProfileRegistry().profiles, []);
  assert.equal(existsSync(join(world.machineRoot, "machine", "profile-verifiers.json")), original);
  const replacement = next.signUp(fields);
  assert.ok(replacement.state === "onboarding");
  assert.notEqual(replacement.profileId, draft.profileId);
  await next.cancelOnboarding(replacement.token, replacement.operationId);
  assert.equal(existsSync(join(world.machineRoot, "machine", "profile-verifiers.json")), original);
});

it.each(["same name", "different name"])("refuses repeat setup during enrollment, while active and after settlement without writes (%s)", async mode => {
  const world = await createProfileSessionWorld();
  onTestFinished(world.close);
  const session = world.open();
  const fields = { ...BOUND_FIXTURE_SIGN_IN, firstName: "Fixture", lastName: "Operator", createdAt: "2026-11-01T12:00:00.000Z" };
  const { firstName, lastName, createdAt, email: ucpathUsername, password: ucpathPassword } = fields;
  const bare = { firstName, lastName, createdAt, ucpathUsername, ucpathPassword };
  const beforeSetup = world.machine.readProfileRegistry();
  const obsolete = { ...bare, ...BOUND_FIXTURE_SIGN_IN };
  const rejected = session.signUp(obsolete);
  assert.ok(rejected.state === "refused" && rejected.code === "PROFILE_SETUP_REFUSED");
  assert.deepEqual(world.machine.readProfileRegistry(), beforeSetup);
  assert.deepEqual(world.machine.machine.readProfileOperations(), []);
  const draft = session.signUp(bare);
  assert.equal(draft.state, "onboarding");
  const snapshot = () => [world.machine.readProfileRegistry(), world.machine.machine.readProfileOperations(),
    existsSync(join(world.machineRoot, "machine", "profile-verifiers.json")), world.credentialBytes(draft.profileId)];
  const refuse = () => {
    const before = snapshot();
    for (const request of [{ ...bare, email: "other@example.org", password: fields.password }, withFixtureUcpath({ ...fields, firstName: mode === "same name" ? firstName : "Second" }), bare]) {
      const result = session.signUp(request);
      assert.equal(result.state, "refused");
      assert.equal(result.code, "PROFILE_ALREADY_SET_UP");
      assert.deepEqual(snapshot(), before);
    }
  };
  refuse();
  const active = await finishProfileOnboarding(session, draft);
  assert.equal(active.state, "active");
  refuse();
  assert.equal((await world.logOut(session, active.token, fields.createdAt)).state, "signed-out");
  refuse();
});

it.each(["pending", "ready"])("refuses direct machine registration before and after restart with a %s person", async stage => {
  const f = await publicProfileShellFixture();
  let machine = f.machine;
  const session = createSyntheticProfileSession({ admission: machine, machineRoot: machine.stateRoot });
  const fields = { ...BOUND_FIXTURE_SIGN_IN, firstName: "Fixture", lastName: "Operator", createdAt: IsoInstantSchema.parse("2026-11-01T12:00:00.000Z") };
  try {
    const draft = session.signUp(withFixtureUcpath(fields));
    assert.equal(draft.state, "onboarding");
    const [operation] = machine.machine.readProfileOperations();
    assert.ok(operation?.kind === "sign-up");
    if (stage === "ready") assert.equal((await finishProfileOnboarding(session, draft)).state, "active");
    await session.close();
    const refuse = () => {
      const before = storageTree(f.root);
      const { firstName, lastName, createdAt, commandFingerprint } = operation;
      for (const login of [{}, { emailKey: null }]) {
        assert.throws(() => machine.machine.beginProfileSignUp({ firstName, lastName, createdAt, commandFingerprint, ...login }), "emailKey" in login ? /emailKey/u : /profile-already-set-up/u);
        assert.deepEqual(storageTree(f.root), before);
      }
    };
    refuse();
    machine.release();
    machine = acquireEntrypointAdmission(f.root, "exclusive", f.lifetime);
    refuse();
  } finally {
    machine.release();
    await f.lifetime.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

it("holds a recorded second Finish on restart without publishing its verifier or consuming its operation", async () => {
  const { seedHistoricalProfile } = await import("../../support/helpers/backend/historical-profile.js");
  const f = await publicProfileShellFixture();
  let machine = f.machine;
  const fields = { ...BOUND_FIXTURE_SIGN_IN, firstName: "Fixture", lastName: "Operator", createdAt: "2026-11-01T12:00:00.000Z" };
  try {
    await seedHistoricalProfile(machine, fields, "ready");
    createProfileRegistry(machine).advanceSession(null);
    await seedHistoricalProfile(machine, { ...fields, email: `second-${BOUND_FIXTURE_SIGN_IN.email}` }, "publishing");
    machine.release();
    machine = acquireEntrypointAdmission(f.root, "exclusive", f.lifetime);
    const session = createSyntheticProfileSession({ admission: machine, machineRoot: machine.stateRoot });
    try {
      const before = storageTree(machine.stateRoot);
      await assert.rejects(session.recoverOnboarding(), /profile-already-set-up/u);
      assert.deepEqual(storageTree(machine.stateRoot), before);
    } finally { await session.close(); }
  } finally {
    machine.release();
    await f.lifetime.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});
