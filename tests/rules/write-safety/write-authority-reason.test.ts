import assert from "node:assert/strict";
import { it } from "vitest";
import { deriveWriteAuthorityReason, WriteSafetyAuthorityError } from "../../../src/rules/write-safety/write-authority-reason.js";

it("keeps interrupted write details only in the authority digest", () => {
  const detail = "synthetic interrupted submission";
  const reason = deriveWriteAuthorityReason("interrupted-write", "authority-row", detail);
  const other = deriveWriteAuthorityReason("interrupted-write", "authority-row", "another synthetic submission");
  assert.match(reason.evidence.digest, /^[a-f0-9]{64}$/u);
  assert.notEqual(reason.evidence.digest, other.evidence.digest);
  const refusal = new WriteSafetyAuthorityError("Save outcome unknown", reason);
  assert.deepEqual(refusal.authorityReason, { version: 1, code: "interrupted-write", evidence: { kind: "authority-row", digest: reason.evidence.digest } });
  assert.equal(JSON.stringify(refusal).includes(detail), false);
  assert.throws(() => new WriteSafetyAuthorityError("Save outcome unknown", { ...reason, evidence: { ...reason.evidence, detail } }));
});
