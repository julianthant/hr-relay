import assert from "node:assert/strict";
import { describe, it } from "vitest";
import fixture from "../../support/fixtures/ui/ucpath/emergency-contact.fixture.json";
import { UcpathContactRefusedError, UcpathEmergencyContactInputSchema } from "../../../src/models/systems/ucpath/emergency-contacts.js";
import { EMERGENCY_CONTACT_MEMBER_EXAMPLE } from "../../../src/models/workflows/emergency-contact-member/input.js";
import { approvedEmergencyContact, contactEffect } from "../../../src/rules/ucpath/emergency-contact.js";

const input = UcpathEmergencyContactInputSchema.parse(fixture.input);
const record = EMERGENCY_CONTACT_MEMBER_EXAMPLE.record;
const withRelationship = (relationship: string) => ({ ...input, contact: { ...input.contact, relationship } });
const read = (path: string, value: string) => ({ state: "read" as const, path, raw: value, value, confidence: 1 });
function withAnswers(answers: ReturnType<typeof read>[]) {
  const paths = new Set(answers.map(answer => answer.path));
  return { ...record, fields: { ...record.fields, answers: [...record.fields.answers.filter(answer => !paths.has(answer.path)), ...answers] } };
}

describe("emergency contact relationship choices", () => {
  it.each([
    ["Mum", "Parent"], ["ma", "Parent"], ["Papa", "Parent"], ["pa", "Parent"], ["Mother", "Parent"],
    ["Bro", "Sibling"], ["sis", "Sibling"], ["Grandma", "Grand Parent"], ["grandpa", "Grand Parent"],
    ["Grandson", "Grandchild"], ["Granddaughter", "Grandchild"], ["Domestic  Partner", "Domestic Partner Adult"],
    ["Doctor", "Medical Provider"], [" grand   parent ", "Grand Parent"], ["OTHER RELATIVE", "Other Relative"],
    ["Domestic Partner Child", "Domestic Partner Child"], ["Other", "Other"],
  ])("maps the supported alias %j to the closed choice %s", (relationship, label) => {
    assert.equal(contactEffect(withRelationship(relationship)).relationship, label);
  });

  it.each(["Guardian", "Stepmother", "Mother-in-law", "Mom.", "hasOwnProperty", "__proto__", "Fiance"])(
    "keeps the unknown relationship %j for manual correction instead of Other", relationship => {
      assert.throws(() => contactEffect(withRelationship(relationship)),
        (error: unknown) => error instanceof UcpathContactRefusedError && error.code === "relationship-unmapped");
    });
});

describe("emergency contact address choices", () => {
  it.each(["explicit", "same-as-employee"] as const)("preserves the reviewed %s address and exact fields", kind => {
    const shared = [["address1", "1 Example Street"], ["city", "Example"], ["state", "CA"], ["postalCode", "90000"]] as const;
    const reviewed = withAnswers([...shared.map(([key, value]) => read(`contact.${key}`, value)), ...shared.map(([key, value]) => read(`employee.${key}`, value))]);
    const address = { kind, fields: { address1: "1 Example Street", address2: "Unit 2", city: "Example", state: "CA", postalCode: "90000", country: "United States" } };
    assert.deepEqual(approvedEmergencyContact({ ...reviewed, contactAddress: address }).contact.address, address);
  });

  it("refuses older records without an explicit choice even with matching addresses", () => {
    const { contactAddress: _address, ...older } = withAnswers([read("employee.address1", "Employee street"), read("contact.address1", "Employee street")]);
    assert.throws(() => approvedEmergencyContact(older), /address-choice-unresolved/u);
  });

  it("refuses a missing country and contradictory reviewed values", () => {
    const address = record.contactAddress;
    assert.ok(address);
    assert.throws(() => approvedEmergencyContact({ ...record, contactAddress: { ...address, fields: { ...address.fields, country: null } } }), /address-choice-unresolved/u);
    assert.throws(() => approvedEmergencyContact(withAnswers([read("contact.address1", "Different street")])), /address-choice-unresolved/u);
    const reviewed = withAnswers([read("employee.address1", "Different street")]);
    assert.throws(() => approvedEmergencyContact({ ...reviewed, contactAddress: { ...address, kind: "same-as-employee" } }), /address-choice-unresolved/u);
  });

  it("refuses an unresolved address choice and preserves the explicit choice and its country", () => {
    assert.throws(() => contactEffect({ ...input, contact: { ...input.contact, address: { kind: "unspecified" } } }),
      (error: unknown) => error instanceof UcpathContactRefusedError && error.code === "address-choice-unresolved");
    const fields = input.contact.address.kind === "explicit" ? input.contact.address.fields : assert.fail("the fixture address is explicit");
    const same = { kind: "same-as-employee" as const, fields };
    assert.deepEqual(contactEffect({ ...input, contact: { ...input.contact, address: same } }).address, same);
    const foreign = { kind: "explicit" as const, fields: { address1: "1 Example Road", address2: null, city: "Example", state: null, postalCode: null, country: "Canada" } };
    assert.deepEqual(contactEffect({ ...input, contact: { ...input.contact, address: foreign } }).address, foreign);
    const unset = { ...foreign, fields: { ...foreign.fields, country: null } };
    assert.deepEqual(contactEffect({ ...input, contact: { ...input.contact, address: unset } }).address, unset);
  });
});
