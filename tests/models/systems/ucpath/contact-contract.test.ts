import assert from "node:assert/strict";
import { describe,it } from "vitest";
import { ERROR_CATALOG,failureCodeFromTaskCode } from "../../../../src/models/failures/error-catalog.js";
import { emergencyContactIdempotencyKey, example } from "../../../../src/models/systems/ucpath/contact-contract.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { approvedEmergencyContact, contactEffect, planEmergencyContact } from "../../../../src/rules/ucpath/emergency-contact.js";
import { EMERGENCY_CONTACT_MEMBER_EXAMPLE } from "../../../../src/models/workflows/emergency-contact-member/input.js";
import { contactEffectIdentity, UcpathContactRefusalCodeSchema } from "../../../../src/models/systems/ucpath/emergency-contacts.js";
import { UcpathMatchEmergencyContact } from "../../../../src/models/systems/ucpath/match-emergency-contact.js";
import { UcpathReadEmergencyContacts } from "../../../../src/models/systems/ucpath/read-emergency-contacts.js";
import { UcpathStageEmergencyContact } from "../../../../src/models/systems/ucpath/stage-emergency-contact.js";

describe("UCPath contact contracts awaiting workflow integration", () => {
  it("declares every named driver refusal with dashboard text for all three contracts", () => {
    for (const contract of [UcpathReadEmergencyContacts, UcpathStageEmergencyContact, UcpathMatchEmergencyContact]) {
      assert.deepEqual([...contract.errorCodes].sort(), [...UcpathContactRefusalCodeSchema.options].sort());
      for (const code of contract.errorCodes) {
        assert.equal(Object.hasOwn(ERROR_CATALOG, failureCodeFromTaskCode(code)), true);
      }
    }
  });

  it("binds the exact approved choice and address fields to the permanent key", () => {
    const input = approvedEmergencyContact(EMERGENCY_CONTACT_MEMBER_EXAMPLE.record);
    const address = input.contact.address;
    assert.ok(address.kind === "explicit");
    const target = { ...input, plan: planEmergencyContact(example.contacts, contactEffect(input)) };
    const key = emergencyContactIdempotencyKey(target);
    const historicalEffect = { ...target.plan.effect, address: { ...address, fields: { ...address.fields, country: null } } };
    assert.equal(key, `ucpath:emergency-contact|${sha256Hex(JSON.stringify([target.emplId, contactEffectIdentity(historicalEffect)]))}`);
    for (const changed of [
      { ...address, kind: "same-as-employee" as const },
      { ...address, fields: { ...address.fields, address2: "Unit 2" } },
      { ...address, fields: { ...address.fields, country: "Canada" } },
    ]) {
      const revised = { ...input, contact: { ...input.contact, address: changed } };
      const plan = planEmergencyContact(example.contacts, contactEffect(revised));
      assert.notEqual(emergencyContactIdempotencyKey({ ...revised, plan }), key);
      assert.throws(() => emergencyContactIdempotencyKey({ ...input, plan }), /contact-plan-refused/u);
    }
    const incomplete = { ...input, contact: { ...input.contact, address: { ...address, fields: { ...address.fields, country: null } } } };
    assert.throws(() => emergencyContactIdempotencyKey({ ...incomplete, plan: target.plan }), /contact-plan-refused/u);
  });

  it("keeps saved-effect comparison observational without protected-write authority", () => {
    assert.equal(UcpathMatchEmergencyContact.effect, "read");
    assert.equal("writeSafety" in UcpathMatchEmergencyContact, false);
  });
});
