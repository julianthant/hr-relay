import { describe, expect, it } from "vitest";
import { oathSignatureVerdict } from "../../../../src/backend/systems/ucpath/oath-verdict.js";
import { OathProfileSchema } from "../../../../src/models/systems/ucpath/oath-signature.js";
import { OATH_PROFILE, OATH_TARGET } from "../../../support/fixtures/oath-signature.js";

describe("persisted Oath Signature proof", () => {
  it("serializes only the complete matching singleton observation into the receipt", () => {
    const profile = OathProfileSchema.parse({ ...OATH_PROFILE, dates: [OATH_TARGET.signatureDate], explicitEmpty: false, displayedName: "EXAMPLE, ALEX" });
    const verdict = oathSignatureVerdict(OATH_TARGET, profile);
    expect(verdict).toEqual({ state: "present", proof: {
      kind: "ucpath-oath-signature", emplId: OATH_TARGET.emplId, signatureDate: OATH_TARGET.signatureDate,
      source: "reopened-person-profile", profile: {
        emplId: OATH_PROFILE.emplId, displayedName: profile.displayedName,
        pageStateId: profile.pageStateId, observation: "persisted", explicitEmpty: false,
        date: OATH_TARGET.signatureDate, dateCount: 1, observedAt: profile.observedAt,
      },
    } });
  });

  it("leaves an empty persisted or a matching staged profile without present proof", () => {
    expect(oathSignatureVerdict(OATH_TARGET, OATH_PROFILE).state).toBe("absent");
    const staged = OathProfileSchema.parse({ ...OATH_PROFILE, observation: "staged", dates: [OATH_TARGET.signatureDate], explicitEmpty: false });
    expect(oathSignatureVerdict(OATH_TARGET, staged).state).toBe("unknown");
  });

  it.each([
    { dates: ["2026-11-02"] },
    { dates: ["2026-11-01", "2026-11-01"] },
    { dates: ["2026-11-01", "2026-11-02"] },
  ])("refuses conflicting or extra observations: $dates", ({ dates }) => {
    const profile = OathProfileSchema.parse({ ...OATH_PROFILE, dates, explicitEmpty: false });
    expect(() => oathSignatureVerdict(OATH_TARGET, profile)).toThrow(expect.objectContaining({ code: "OATH_DATE_CONFLICT" }));
  });
});
