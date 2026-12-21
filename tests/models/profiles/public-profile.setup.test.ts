import assert from "node:assert/strict";
import { it } from "vitest";
import * as profile from "../../../src/models/profiles/public-profile.js";

it("exposes neither signup requests nor local login fields on a blank workspace", () => {
  assert.equal("ProfileSignUpRequestSchema" in profile, false);
  assert.deepEqual(profile.ProfileAccountSchema.parse({}), {});
  for (const field of ["username", "email", "password", "lastSignedInAt", "ucpathPassword"]) {
    assert.equal(profile.ProfileAccountSchema.safeParse({ [field]: "synthetic" }).success, false);
  }
});
