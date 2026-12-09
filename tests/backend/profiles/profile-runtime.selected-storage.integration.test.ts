import assert from "node:assert/strict";
import { it } from "vitest";
import { captureSelectedProfileStorage } from "../../../src/backend/profiles/profile-runtime.js";
import { createProfileRegistry } from "../../../src/backend/profiles/registry.js";
import { withOperationProof } from "../../../src/backend/storage/configuration/credential-safe-file.js";
import { createBoundProfileFixture } from "../../support/helpers/admission-fixture.js";

it("refuses captured profile storage once the session generation changes", async () => {
  const f = await createBoundProfileFixture();
  try {
    const profileId = f.admission.profileBinding.profileId;
    const selected = withOperationProof(() => captureSelectedProfileStorage(f.machine));
    assert.equal(selected.profileId, profileId);
    withOperationProof(() => { selected.assertCurrent(); });
    createProfileRegistry(f.machine).advanceSession(profileId);
    assert.throws(() => { withOperationProof(() => { selected.assertCurrent(); }); }, /profile-session-stale/u);
  } finally { await f.close(); }
});
