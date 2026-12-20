import assert from "node:assert/strict";
import { it } from "vitest";
import { openSeedWorkspace } from "../../../scripts/seeds/seed-profile.js";
import { createProfileSessionWorld } from "../../support/helpers/backend/profile-session-world.js";

it("opens one seeded workspace without credentials and refuses to seed over it", async () => {
  const world = await createProfileSessionWorld("exclusive");
  try {
    const at = "2026-11-24T20:00:00.000Z";
    const profileId = openSeedWorkspace(world.machine, at);
    const opened = world.machine.readProfileRegistry();
    assert.equal(opened.profiles.length, 1);
    assert.equal(opened.activeProfileId, profileId);
    const [row] = opened.profiles;
    assert.ok(row);
    assert.equal(row.profileId, profileId);
    assert.equal(row.registration.workspace, true);
    assert.equal(row.duoState, "not-set-up");
    assert.equal(row.firstName, undefined);
    assert.equal(row.lastName, undefined);
    assert.deepEqual(world.machine.machine.readProfileOperations(), []);
    assert.deepEqual(world.savedLogin(profileId), { userId: undefined, password: undefined });
    assert.throws(() => openSeedWorkspace(world.machine, at), { message: "seed-workspace-not-empty" });
    assert.deepEqual(world.machine.readProfileRegistry(), opened);
  } finally { await world.close(); }
});
