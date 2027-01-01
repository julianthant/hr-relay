import assert from "node:assert/strict";
import { it } from "vitest";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { bindIssuedLayoutAccess, readIssuedLayoutAccess } from "../../../../src/backend/storage/admission/issued-layout-access.js";

it("keeps issued layout access live, scope checked and bound once", () => {
  const admission = RuntimeAdmission.issue.syntheticFixture(":memory:");
  try {
    assert.equal(readIssuedLayoutAccess(admission), undefined);
    assert.throws(() => bindIssuedLayoutAccess(admission, () => undefined), /layout-access-already-bound/u);
    assert.throws(() => readIssuedLayoutAccess(undefined), /runtime-admission: required/u);
  } finally {
    admission.release();
  }
  assert.throws(() => readIssuedLayoutAccess(admission), /released/u);
});
