import { createProfileSession, createProfileSessionPorts } from "../../../src/backend/profiles/profile-session.js";
import assert from "node:assert/strict";
import { persistRegistry, seedHistoricalProfile } from "../../support/helpers/backend/historical-profile.js";
import { createProfileRegistry } from "../../../src/backend/profiles/registry.js";
import { it } from "vitest";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { createProfileSessionWorld } from "../../support/helpers/backend/profile-session-world.js";

const at = "2026-09-06T12:00:00.000Z";
const alex = { firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "relay-fixture-password", createdAt: at };

it("exposes no signup operation on either runtime session port", async () => {
  const world = await createProfileSessionWorld();
  try {
    const { session, settlement } = createProfileSessionPorts({ admission: world.machine, machineRoot: world.machineRoot });
    try {
      assert.equal("signUp" in session, false);
      assert.equal("signUp" in settlement, false);
      assert.deepEqual(world.machine.readProfileRegistry().profiles, []);
      assert.deepEqual(world.machine.machine.readProfileOperations(), []);
    } finally { session.close(); }
  } finally { await world.close(); }
});

it("opens the one ready person without any local login operation", async () => {
  const world = await createProfileSessionWorld();
  try {
    const { profileId, epoch } = await world.signUp(world.open(), alex);
    const session = createProfileSession({ admission: world.machine, machineRoot: world.machineRoot });
    for (const name of ["signUp", "signIn", "resumeSignedInProfile", "logOut", "authorizeLogoutContinuation", "changePassword", "changeUsername"]) assert.equal(name in session, false);
    const opened = session.openInstallationPerson({ at });
    assert.ok(opened.state === "active", JSON.stringify(opened));
    assert.deepEqual([opened.profileId, opened.epoch], [profileId, epoch + 1]);
    session.close();
  } finally { await world.close(); }
});

it("opens the one ready person after a log out cleared the selection", async () => {
  const world = await createProfileSessionWorld();
  try {
    const first = world.open(), active = await world.signUp(first, alex);
    assert.equal((await world.logOut(first, active.token, at)).state, "signed-out");
    assert.equal(world.machine.readProfileRegistry().activeProfileId, null);
    const opened = world.open().openInstallationPerson({ at });
    assert.ok(opened.state === "active" && opened.profileId === active.profileId);
  } finally { await world.close(); }
});

it("does not open a person whose log out is unsettled", async () => {
  const world = await createProfileSessionWorld();
  try {
    const first = world.open(), active = await world.signUp(first, alex);
    assert.equal(first.settlement.beginErasure(active.token, { at }).state, "cancelling");
    const before = world.machine.readProfileRegistry();
    const refused = world.open().openInstallationPerson({ at });
    assert.ok(refused.state === "cancelling" && refused.code === "PROFILE_LOGOUT_BLOCKED");
    assert.deepEqual(world.machine.readProfileRegistry(), before);
  } finally { await world.close(); }
});

it("refuses an installation with nobody or with several ready people", async () => {
  const world = await createProfileSessionWorld();
  try {
    const session = world.open();
    assert.equal(session.openInstallationPerson({ at }).state, "refused");
    for (const [index, email] of ["alex@ucsd.edu", "other@ucsd.edu", "fixture@ucsd.edu"].entries()) {
      await seedHistoricalProfile(world.machine, { ...alex, email }, "ready");
      createProfileRegistry(world.machine).advanceSession(null);
      const opened = index === 0 ? undefined : session.openInstallationPerson({ at });
      if (opened === undefined) continue;
      assert.ok(opened.state === "refused" && opened.code === "PROFILE_MULTIPLE_PEOPLE");
      assert.match(opened.message, new RegExp(`^${String(index + 1)} people `, "u"));
    }
  } finally { await world.close(); }
});

it("opens one unnamed dashboard workspace without university credentials across restarts", async () => {
  const world = await createProfileSessionWorld();
  try {
    const first = world.open().openInstallationPerson({ at, createWorkspace: true });
    assert.ok(first.state === "active");
    const reopened = world.open().openInstallationPerson({ at, createWorkspace: true });
    assert.ok(reopened.state === "active");
    assert.equal(reopened.profileId, first.profileId);
    const { profiles } = world.machine.readProfileRegistry();
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0]?.firstName, undefined);
    assert.equal(profiles[0]?.duoState, "not-set-up");
  } finally { await world.close(); }
});

it("recovers the recorded workspace instead of allocating another after interruption", async () => {
  const world = await createProfileSessionWorld();
  try {
    const pending = world.machine.machine.beginProfileSignUp({
      workspace: true, createdAt: IsoInstantSchema.parse(at), commandFingerprint: "a".repeat(64),
    });
    const opened = world.open().openInstallationPerson({ at, createWorkspace: true });
    assert.ok(opened.state === "active" && opened.profileId === pending.profileId);
    assert.deepEqual(world.machine.machine.readProfileOperations(), []);
    assert.equal(world.machine.readProfileRegistry().profiles.length, 1);
  } finally { await world.close(); }
});

it("holds an unfinished named draft without assigning a workspace owner", async () => {
  const world = await createProfileSessionWorld();
  try {
    const pending = world.machine.machine.beginProfileSignUp({
      firstName: alex.firstName, lastName: alex.lastName, createdAt: IsoInstantSchema.parse(at), commandFingerprint: "a".repeat(64),
    });
    const before = world.machine.readProfileRegistry();
    const held = world.open().openInstallationPerson({ at, createWorkspace: true });
    assert.ok(held.state === "refused" && held.code === "PROFILE_TRANSITION_BLOCKED");
    assert.deepEqual(world.machine.readProfileRegistry(), before);
    assert.deepEqual(world.machine.machine.readProfileOperations(), [pending]);
  } finally { await world.close(); }
});

it("refuses a wiped registration before advancing the selected person", async () => {
  const world = await createProfileSessionWorld();
  try {
    await world.signUp(world.open(), alex);
    const registry = world.machine.readProfileRegistry();
    persistRegistry(world.machine, { ...registry, profiles: registry.profiles.map(row => ({ ...row, credentialState: "wiped" })) });
    const before = world.machine.readProfileRegistry();
    const result = world.open().openInstallationPerson({ at });
    assert.ok(result.state === "refused" && result.code === "PROFILE_AUTHORITY_UNAVAILABLE");
    assert.deepEqual(world.machine.readProfileRegistry(), before);
  } finally { await world.close(); }
});

it("keeps a saved historical draft bound to its issuing session when another session opens", async () => {
  const world = await createProfileSessionWorld();
  try {
    const owner = world.open();
    const draft = owner.signUp({ firstName: alex.firstName, lastName: alex.lastName,
      ucpathUsername: alex.email, ucpathPassword: alex.password, createdAt: at });
    assert.equal(draft.state, "onboarding");
    const operations = world.machine.machine.readProfileOperations();
    const [pending] = operations;
    assert.equal(operations.length, 1);
    assert.ok(pending?.kind === "sign-up" && pending.credentials.phase === "ready");
    assert.equal(pending.operationId, draft.operationId);
    const registry = world.machine.readProfileRegistry(), bytes = world.credentialBytes(draft.profileId);
    const other = createProfileSession({ admission: world.machine, machineRoot: world.machineRoot });
    try {
      const held = other.openInstallationPerson({ at, createWorkspace: true });
      assert.ok(held.state === "refused" && held.code === "PROFILE_TRANSITION_BLOCKED");
      assert.throws(() => other.readOnboarding(draft.token, draft.operationId), { code: "PROFILE_SESSION_STALE" });
      await assert.rejects(other.cancelOnboarding(draft.token, draft.operationId), { code: "PROFILE_SESSION_STALE" });
    } finally { other.close(); }
    assert.deepEqual(world.machine.machine.readProfileOperations(), operations);
    assert.deepEqual(world.machine.readProfileRegistry(), registry);
    assert.deepEqual(world.credentialBytes(draft.profileId), bytes);
    assert.equal(owner.readOnboarding(draft.token, draft.operationId).profileId, draft.profileId);
    assert.deepEqual(await owner.cancelOnboarding(draft.token, draft.operationId), { state: "signed-out" });
    assert.deepEqual(world.machine.machine.readProfileOperations(), []);
  } finally { await world.close(); }
});
