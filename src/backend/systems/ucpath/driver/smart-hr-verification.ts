import { DateOnlySchema, ScenarioIdSchema } from "../../../../rules/identity/ids.js";

export const SMART_HR_FIXTURE_EVIDENCE = "tests/support/fixtures/ui/ucpath/smart-hr-termination.fixture.json";
export const SMART_HR_LIVE_EVIDENCE = "tests/support/fixtures/ui/ucpath/smart-hr-termination.live.json";
export const SS_EMPLID_PORT_KEY = "ssSmartHRTransactions.emplIdInput()";

export function terminationVerification(scenario: string, legacyKey: string) {
  return {
    verifiedAt: DateOnlySchema.parse("2026-08-14"),
    fixtureEvidenceRef: SMART_HR_FIXTURE_EVIDENCE,
    liveReadOnlyEvidenceRef: SMART_HR_LIVE_EVIDENCE,
    scenarios: [ScenarioIdSchema.parse(scenario)],
    portMapRows: [{ system: "ucpath" as const, legacyKey }],
  };
}
