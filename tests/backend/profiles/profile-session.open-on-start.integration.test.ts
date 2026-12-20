import assert from "node:assert/strict";
import { it } from "vitest";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { createProfileVerifiers } from "../../../src/backend/storage/configuration/verifier-store.js";
import { createProfileSessionWorld } from "../../support/helpers/backend/profile-session-world.js";

const at = "2026-09-06T12:00:00.000Z";
const alex = { firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "relay-fixture-password", createdAt: at };

it("opens the one ready person while the password lockout holds", async () => {
  const world = await createProfileSessionWorld();
  try {
    const { profileId, epoch } = await world.signUp(world.open(), alex);
    const verifiers = createProfileVerifiers(world.machineRoot), nowMs = Date.parse(at);
    while (!verifiers.locked(profileId, nowMs)) verifiers.recordFailure(profileId, nowMs);
    const session = world.open();
    assert.equal(session.signIn({ email: alex.email, password: alex.password, at }).state, "refused");
    const opened = session.openInstallationPerson({ at });
    assert.ok(opened.state === "active", JSON.stringify(opened));
    assert.deepEqual([opened.profileId, opened.epoch], [profileId, epoch + 1]);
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
    assert.equal(first.logOut(active.token, { at }).state, "cancelling");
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
      const active = await world.signUp(session, { ...alex, email });
      assert.equal((await world.logOut(session, active.token, at)).state, "signed-out");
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
      workspace: true, emailKey: null, createdAt: IsoInstantSchema.parse(at), commandFingerprint: "a".repeat(64),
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
      emailKey: null, firstName: alex.firstName, lastName: alex.lastName, createdAt: IsoInstantSchema.parse(at), commandFingerprint: "a".repeat(64),
    });
    const before = world.machine.readProfileRegistry();
    const held = world.open().openInstallationPerson({ at, createWorkspace: true });
    assert.ok(held.state === "refused" && held.code === "PROFILE_TRANSITION_BLOCKED");
    assert.deepEqual(world.machine.readProfileRegistry(), before);
    assert.deepEqual(world.machine.machine.readProfileOperations(), [pending]);
  } finally { await world.close(); }
});
