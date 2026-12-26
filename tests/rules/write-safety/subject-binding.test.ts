import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { normalizeSubjectIdentifier, readInputPath, subjectBindingDigest } from "../../../src/rules/write-safety/subject-binding.js";

const OWNER = "fixture/save";

it("keeps the digest that stored binding proofs hold", () => {
  assert.equal(subjectBindingDigest("name", "fixture hire"), "c3fffd4b87b352c482cebcd9cf40dc1c461aee0616289fa27817057b19ff777d");
  assert.equal(subjectBindingDigest("eid", "10800000"), "cb8e3d54b76e4d3c6def5c03204716c3948746ea8d9d90ac2878bce2ea0498f5");
});

it("normalizes a name and an Employee ID", () => {
  assert.equal(normalizeSubjectIdentifier("name", "  Fixture   HIRE ", OWNER), "fixture hire");
  assert.equal(normalizeSubjectIdentifier("eid", " 1080 0000 ", OWNER), "10800000");
});

it.each([
  { identity: "eid", raw: "12345", refusal: /does not normalize to an EID/u },
  { identity: "name", raw: "   ", refusal: /subject name is empty/u },
  { identity: "eid-and-name", raw: "Fixture Hire", refusal: /no registered value format/u },
] as const)("refuses an unusable $identity subject", ({ identity, raw, refusal }) => {
  expect(() => normalizeSubjectIdentifier(identity, raw, OWNER)).toThrow(refusal);
});

it("reads the subject at its input path and refuses a missing or empty one", () => {
  assert.equal(readInputPath({ employee: { name: "Fixture Hire" } }, "employee.name", OWNER), "Fixture Hire");
  assert.throws(() => readInputPath({ employee: {} }, "employee.name", OWNER), /no value at subject path "employee\.name"/u);
  assert.throws(() => readInputPath({ employee: null }, "employee.name", OWNER), /no value at subject path/u);
  assert.throws(() => readInputPath({ employee: { name: "" } }, "employee.name", OWNER));
});
