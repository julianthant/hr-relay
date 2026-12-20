import assert from "node:assert/strict";
import { it } from "vitest";
import { PROFILE_WAIT_CODES, ProfilePasswordChangeRequestSchema, RELAY_SIGN_IN_FIELD_MAX, profilePendingStep } from "../../../src/models/profiles/public-profile.js";

const refused = (code: "BROWSER_CLOSURE_UNPROVED" | "PROFILE_DUO_REENROL_BUSY" | "PROFILE_LOGOUT_BLOCKED" | "PROFILE_SIGN_IN_REFUSED" | "PROFILE_TRANSITION_BLOCKED") => ({ state: "refused", code }) as const;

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
  assert.equal(profilePendingStep("logout", refused("PROFILE_SIGN_IN_REFUSED")), "beside");
  assert.equal(profilePendingStep("logout", { state: "signed-out" }), "terminal");
  assert.equal(profilePendingStep("logout", refused("BROWSER_CLOSURE_UNPROVED")), "terminal");
});

it("accepts only a replacement password the sign-in form can enter", () => {
  const accepts = (newPassword: string) => ProfilePasswordChangeRequestSchema.safeParse({ currentPassword: "current", newPassword }).success;
  assert.equal(RELAY_SIGN_IN_FIELD_MAX, 160);
  assert.equal(accepts("p".repeat(160)), true);
  for (const refusedPassword of ["", "p".repeat(161), "line\nbreak", "carriage\rreturn"]) assert.equal(accepts(refusedPassword), false);
});
