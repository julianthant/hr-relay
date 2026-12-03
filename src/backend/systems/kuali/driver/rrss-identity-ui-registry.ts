import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { DateOnlySchema, ScenarioIdSchema } from "../../../../rules/identity/ids.js";
import { KUALI_RRSS_DISPLAYED_EID, KUALI_RRSS_DOCUMENT_READY, KUALI_RRSS_DOCUMENT_SCREEN, KUALI_RRSS_EID_FIELD } from "../../../../models/ui/kuali-rrss-document.js";

export const FIXTURE_EVIDENCE = "tests/support/fixtures/ui/kuali/rrss-document.fixture.json";

export const LIVE_EVIDENCE = "tests/support/fixtures/ui/kuali/rrss-document.live.json";

const IDENTITY_SCENARIO = "ui/kuali-rrss-document-identity";

const EID_PORT_KEY = "separationForm.eid()";

const VERIFIED_AT = "2026-08-04";

export const KUALI_RRSS_SPACE_ID = "5e47518b90adda9474c14adb";

export function verification(scenario: string, legacyKey: string) {
  return {
    verifiedAt: DateOnlySchema.parse(VERIFIED_AT),
    fixtureEvidenceRef: FIXTURE_EVIDENCE,
    liveReadOnlyEvidenceRef: LIVE_EVIDENCE,
    scenarios: [ScenarioIdSchema.parse(scenario)],
    portMapRows: [{ system: "kuali" as const, legacyKey }],
  };
}

export const KUALI_RRSS_IDENTITY_ROWS = deepFreeze({
  screens: [
    {
      id: KUALI_RRSS_DOCUMENT_SCREEN,
      system: "kuali",
      label: "Kuali RRSS Separation Request Form document",
      searchTerms: ["kuali rrss separation request document screen"],
      sensitivity: "restricted",
      verification: verification(IDENTITY_SCENARIO, EID_PORT_KEY),
    },
  ],
  elements: [
    {
      id: KUALI_RRSS_EID_FIELD,
      system: "kuali",
      screen: KUALI_RRSS_DOCUMENT_SCREEN,
      label: "RRSS document EID field",
      searchTerms: ["kuali rrss document eid field"],
      role: "field",
      effect: "observe",
      sensitivity: "restricted",
      locator: { kind: "role-exact-name", role: "textbox", name: "EID*", exact: true },
      requiredStates: [KUALI_RRSS_DOCUMENT_READY],
      verification: verification(IDENTITY_SCENARIO, EID_PORT_KEY),
      selectorKey: EID_PORT_KEY,
      supersedes: [],
    },
  ],
  states: [
    {
      id: KUALI_RRSS_DOCUMENT_READY,
      system: "kuali",
      screen: KUALI_RRSS_DOCUMENT_SCREEN,
      label: "RRSS document loaded and identifiable",
      searchTerms: ["kuali rrss document ready state"],
      sensitivity: "restricted",
      evidence: [
        { kind: "action-view-url", space: KUALI_RRSS_SPACE_ID },
        { kind: "document-number-heading", level: 1 },
        { kind: "element", element: KUALI_RRSS_EID_FIELD },
      ],

      timeoutMs: 30_000,
      verification: verification(IDENTITY_SCENARIO, EID_PORT_KEY),
    },
  ],
  observations: [
    {
      id: KUALI_RRSS_DISPLAYED_EID,
      system: "kuali",
      screen: KUALI_RRSS_DOCUMENT_SCREEN,
      label: "Displayed RRSS document EID",
      searchTerms: ["authoritative kuali rrss displayed eid"],
      sensitivity: "restricted",
      valueType: "eid",
      read: { kind: "input-value", element: KUALI_RRSS_EID_FIELD, trim: true, valueType: "eid" },
      authoritativeFor: ["subject"],
      verification: verification(IDENTITY_SCENARIO, EID_PORT_KEY),
    },
  ],
  scenarios: [
    {
      id: IDENTITY_SCENARIO,
      kind: "ui-verification",
      title: "A Kuali RRSS document exposes an authoritative exact EID",
      system: "kuali",
      semanticIds: [KUALI_RRSS_EID_FIELD, KUALI_RRSS_DOCUMENT_READY, KUALI_RRSS_DISPLAYED_EID],
      fixtureEvidenceRef: FIXTURE_EVIDENCE,
      liveReadOnlyEvidenceRef: LIVE_EVIDENCE,
      assertions: ["recipe-resolves", "exactly-one-visible"],
    },
  ],
});
