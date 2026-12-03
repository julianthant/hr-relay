import { DateOnlySchema, ScenarioIdSchema } from "../../../../rules/identity/ids.js";

export const KUALI_RRSS_SPACE_ID = "5e47518b90adda9474c14adb";

export const FIXTURE_EVIDENCE = "tests/support/fixtures/ui/kuali/rrss-document.fixture.json";
export const LIVE_EVIDENCE = "tests/support/fixtures/ui/kuali/rrss-document.live.json";

export const READ_FIXTURE_EVIDENCE = "tests/support/fixtures/ui/kuali/separation-document.fixture.json";
export const READ_LIVE_EVIDENCE = "tests/support/fixtures/ui/kuali/separation-document.live.json";
export const READ_VERIFIED_AT = "2026-08-14";

const VERIFIED_AT = "2026-08-04";

export function identityVerification(scenario: string, legacyKey: string) {
  return {
    verifiedAt: DateOnlySchema.parse(VERIFIED_AT),
    fixtureEvidenceRef: FIXTURE_EVIDENCE,
    liveReadOnlyEvidenceRef: LIVE_EVIDENCE,
    scenarios: [ScenarioIdSchema.parse(scenario)],
    portMapRows: [{ system: "kuali" as const, legacyKey }],
  };
}
