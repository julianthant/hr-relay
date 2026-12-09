import assert from "node:assert/strict";
import { renameSync, symlinkSync, unlinkSync } from "node:fs";
import { it, vi } from "vitest";
import { createProfileRegistry } from "../../../../../src/backend/profiles/registry.js";
import { withOperationProof } from "../../../../../src/backend/storage/configuration/credential-safe-file.js";
import { IsoInstantSchema } from "../../../../../src/rules/identity/ids.js";
import { createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";

const seen = vi.hoisted(() => ({ inputs: [] as unknown[] }));
vi.mock("../../../../../src/rules/validation/canonical-json.js", async load => {
  const actual = await load<typeof import("../../../../../src/rules/validation/canonical-json.js")>();
  return { ...actual, canonicalJsonStringify: (input: unknown) => { seen.inputs.push(input); return actual.canonicalJsonStringify(input); } };
});

function registrationFingerprints(): number {
  return seen.inputs.filter(input => typeof input === "object" && input !== null && !Array.isArray(input)
    && Object.keys(input).sort().join(",") === "createdAt,profileId,registration").length;
}

function custodyCheck(live: () => void): number {
  seen.inputs.length = 0;
  withOperationProof(live);
  return registrationFingerprints();
}

it("reuses a verified claim in a later operation without fingerprinting the registration again", async () => {
  const f = await createBoundProfileFixture();
  try {
    custodyCheck(() => { f.admission.assertLive(); });
    assert.equal(custodyCheck(() => { f.admission.assertLive(); }), 0);
  } finally { await f.close(); }
});

it("verifies the claim again once the registry document changes", async () => {
  const f = await createBoundProfileFixture();
  try {
    const profileId = f.admission.profileBinding.profileId;
    custodyCheck(() => { f.admission.assertLive(); });
    createProfileRegistry(f.machine).update(profileId, { lastSignedInAt: IsoInstantSchema.parse("2026-10-30T12:00:00.000Z") });
    assert.ok(custodyCheck(() => { f.admission.assertLive(); }) > 0);
    assert.equal(custodyCheck(() => { f.admission.assertLive(); }), 0);
  } finally { await f.close(); }
});

it("still refuses a profile root replaced by a symbolic link after the claim was verified", async () => {
  const f = await createBoundProfileFixture();
  const root = f.stateRoot, moved = `${root}-moved`;
  try {
    custodyCheck(() => { f.admission.assertLive(); });
    renameSync(root, moved);
    symlinkSync(moved, root);
    try {
      assert.throws(() => { withOperationProof(() => { f.admission.assertLive(); }); }, /directory-integrity/u);
    } finally {
      unlinkSync(root);
      renameSync(moved, root);
    }
  } finally { await f.close(); }
});
