import assert from "node:assert/strict";
import { it } from "vitest";
import { deriveWriteAuthorityReason, WriteSafetyAuthorityError } from "../../../src/rules/write-safety/write-authority-reason.js";

it("keeps source detail out of a refusal and carries only its digest", () => {
  const detail = "source detail";
  const reason = deriveWriteAuthorityReason("prewrite-probe-unknown", "probe", detail);
  const changed = deriveWriteAuthorityReason("prewrite-probe-unknown", "probe", `${detail} changed`);
  assert.notEqual(reason.evidence.digest, changed.evidence.digest);
  assert.deepEqual(Object.keys(reason.evidence).sort(), ["digest", "kind"]);
  const refusal = new WriteSafetyAuthorityError("Refused.", reason, undefined, "TRANSACTION_NOT_REVIEWED");
  assert.equal(refusal.code, "TRANSACTION_NOT_REVIEWED");
  assert.deepEqual(refusal.authorityReason, reason);
  assert.ok(!JSON.stringify([refusal, refusal.message]).includes(detail));
  assert.throws(() => new WriteSafetyAuthorityError("Refused.", { ...reason, detail }));
});
