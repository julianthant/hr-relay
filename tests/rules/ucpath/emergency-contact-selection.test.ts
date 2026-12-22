import assert from "node:assert/strict";
import { it } from "vitest";
import { EMERGENCY_CONTACT_MEMBER_EXAMPLE } from "../../../src/models/workflows/emergency-contact-member/input.js";
import { emergencyContactSelectionIssues } from "../../../src/rules/ucpath/emergency-contact-selection.js";
import { EidSchema, StableRecordIdSchema } from "../../../src/rules/identity/ids.js";

it("returns all selected IDs involved in conflicting effects and separately identifies incomplete records", () => {
  const first = EMERGENCY_CONTACT_MEMBER_EXAMPLE.record;
  const contactAddress = first.contactAddress;
  assert.ok(contactAddress);
  const [second, third, fourth, fifth] = [2, 3, 4, 5].map(index => ({
    ...first, recordId: StableRecordIdSchema.parse(`${"b".repeat(64)}#emergency-contact#${String(index)}`),
  }));
  const conflict = { ...second, contactAddress: { ...contactAddress, kind: "same-as-employee" as const } };
  const unrelated = { ...fourth, assertedEid: EidSchema.parse("10800001") };
  const { contactAddress: _address, ...incomplete } = fifth;
  assert.deepEqual(emergencyContactSelectionIssues([first, conflict, third, unrelated, incomplete]), [
    { code: "CONTACT_APPROVED_FIELDS_INVALID", recordIds: [incomplete.recordId] },
    { code: "CONTACT_APPROVED_PLAN_CONFLICT", recordIds: [first.recordId, second.recordId, third.recordId] },
  ]);
  assert.deepEqual(emergencyContactSelectionIssues([first, second, third, unrelated]), []);
  assert.deepEqual(emergencyContactSelectionIssues([conflict, unrelated]), []);
});
