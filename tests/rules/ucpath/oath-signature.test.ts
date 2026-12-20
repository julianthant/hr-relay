import { describe, expect, it } from "vitest";
import { OathProofSchema } from "../../../src/models/systems/ucpath/oath-signature.js";
import { oathProofExample } from "../../../src/models/systems/ucpath/oath-contract.js";
import { DateOnlySchema } from "../../../src/rules/identity/ids.js";
import { oathProfileState, oathTargetFromWitness, witnessTransition } from "../../../src/rules/ucpath/oath-signature.js";
import { OATH_TARGET, OATH_WITNESS, OATH_PROFILE } from "../../support/fixtures/oath-signature.js";

describe("Oath Signature evidence", () => {
  it("matches only the new-value transition and keeps its exact date", () => {
    expect(witnessTransition([
      ["11/2/2026 2:30 PM", "Fixture", "ProcessStageText", "Witness Ceremony Oath New Hire Signed", "HR Counter Signed"],
      ["11/1/2026 1:27 PM", "Fixture", "ProcessStageText", "Pending", "Witness Ceremony Oath New Hire Signed"],
    ])).toEqual({ signatureDate: "2026-11-01", signatureTime: "1:27 PM" });
  });
  it.each(["2/30/2026 1:27 PM", "11/1/2026", "11/1/2026 13:27 PM", "invalid"]) ("refuses malformed signed timestamps: %s", raw => {
    expect(() => witnessTransition([[raw, "Fixture", "ProcessStageText", "Pending", "Witness Ceremony Oath New Hire Signed"]])).toThrow();
  });
  it("refuses multiple signed transitions rather than choosing a date", () => {
    const row = ["11/1/2026 1:27 PM", "Fixture", "ProcessStageText", "Pending", "Witness Ceremony Oath New Hire Signed"];
    expect(() => witnessTransition([row, row])).toThrow();
  });
  it("preserves a supplied date and otherwise uses the CRM date", () => {
    expect(oathTargetFromWitness({ emplId: OATH_TARGET.emplId }, OATH_WITNESS)).toEqual(OATH_TARGET);
    expect(oathTargetFromWitness({ ...OATH_TARGET, signatureDate: DateOnlySchema.parse("2026-11-02") }, OATH_WITNESS).signatureDate).toBe("2026-11-02");
  });
  it("allows an oath before First Day of Service and refuses another CRM employee", () => {
    expect(oathTargetFromWitness({ ...OATH_TARGET, signatureDate: DateOnlySchema.parse("2026-09-01") }, OATH_WITNESS).signatureDate).toBe("2026-09-01");
    expect(() => oathTargetFromWitness({ ...OATH_TARGET, expectedName: "Other, Person" }, OATH_WITNESS)).toThrow();
  });
  it("requires explicit emptiness or exactly one exact persisted date", () => {
    expect(oathProfileState(OATH_PROFILE, OATH_TARGET)).toBe("absent");
    expect(oathProfileState({ ...OATH_PROFILE, explicitEmpty: false, dates: [OATH_TARGET.signatureDate] }, OATH_TARGET)).toBe("present");
    expect(() => oathProfileState({ ...OATH_PROFILE, explicitEmpty: false }, OATH_TARGET)).toThrow();
    expect(() => oathProfileState({ ...OATH_PROFILE, dates: [OATH_TARGET.signatureDate] }, OATH_TARGET)).toThrow();
  });
  it.each([
    { label: "another date", dates: ["2026-11-02"] }, { label: "duplicates", dates: ["2026-11-01", "2026-11-01"] },
    { label: "mixed dates", dates: ["2026-11-01", "2026-11-02"] },
  ])("refuses conflicting or duplicate dates: $label", ({ dates }) => {
    expect(() => oathProfileState({ ...OATH_PROFILE, explicitEmpty: false, dates: dates.map(date => DateOnlySchema.parse(date)) }, OATH_TARGET)).toThrow(expect.objectContaining({
      code: "OATH_DATE_CONFLICT",
      message: "The Oath Signature dates conflict. Review the existing and requested dates before saving.",
    }));
  });
});

it("refuses a forged persisted proof for a different employee, date or staged page", () => {
  expect(OathProofSchema.safeParse(oathProofExample).success).toBe(true);
  for (const change of [{ emplId: "10000002" }, { signatureDate: "2026-11-02" }, { profile: { ...oathProofExample.profile, observation: "staged" } },
    { profile: { ...oathProofExample.profile, date: "2026-11-02" } }, { profile: { ...oathProofExample.profile, dateCount: 0 } },
    { profile: { ...oathProofExample.profile, dateCount: 2 } }, { profile: { ...oathProofExample.profile, explicitEmpty: true } },
    { profile: { ...oathProofExample.profile, dates: ["2026-11-01"] } }]) {
    expect(OathProofSchema.safeParse({ ...oathProofExample, ...change }).success).toBe(false);
  }
});
