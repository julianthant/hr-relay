import assert from "node:assert/strict";
import { it } from "vitest";
import { PROFILE_WAIT_CODES, profilePendingStep } from "../../../src/models/profiles/public-profile.js";

const refused = (code: "BROWSER_CLOSURE_UNPROVED" | "PROFILE_DUO_REENROL_BUSY" | "PROFILE_LOGOUT_BLOCKED" | "PROFILE_SETUP_REFUSED" | "PROFILE_TRANSITION_BLOCKED") => ({ state: "refused", code }) as const;

it("treats only the busy refusals as waits", () => {
  assert.deepEqual([...PROFILE_WAIT_CODES].sort(), ["PROFILE_DUO_REENROL_BUSY", "PROFILE_LOGOUT_BLOCKED", "PROFILE_TRANSITION_BLOCKED"]);
  for (const code of ["PROFILE_DUO_REENROL_BUSY", "PROFILE_LOGOUT_BLOCKED", "PROFILE_TRANSITION_BLOCKED"] as const) {
    assert.equal(profilePendingStep("duo-switch", refused(code)), "wait");
    assert.equal(profilePendingStep("duo-cancel", refused(code)), "wait");
  }
});

it("keeps a pending log out through waits and sign-in answers and clears it only on a terminal reply", () => {
  assert.equal(profilePendingStep("logout", { state: "cancelling", operationId: "00000000-0000-4000-8000-0000000000a1" }), "wait");
  assert.equal(profilePendingStep("logout", refused("PROFILE_LOGOUT_BLOCKED")), "wait");
  assert.equal(profilePendingStep("logout", refused("PROFILE_SETUP_REFUSED")), "beside");
  assert.equal(profilePendingStep("logout", { state: "signed-out" }), "terminal");
  assert.equal(profilePendingStep("logout", refused("BROWSER_CLOSURE_UNPROVED")), "terminal");
});
