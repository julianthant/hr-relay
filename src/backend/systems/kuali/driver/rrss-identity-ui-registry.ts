import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { KUALI_RRSS_DISPLAYED_EID, KUALI_RRSS_DOCUMENT_READY, KUALI_RRSS_DOCUMENT_SCREEN, KUALI_RRSS_EID_FIELD } from "../../../../models/ui/kuali-rrss-document.js";
import { FIXTURE_EVIDENCE, KUALI_RRSS_SPACE_ID, LIVE_EVIDENCE, identityVerification } from "./rrss-registry-evidence.js";

const IDENTITY_SCENARIO = "ui/kuali-rrss-document-identity";

const EID_PORT_KEY = "separationForm.eid()";

export const KUALI_RRSS_IDENTITY_ROWS = deepFreeze({
  screens: [
    {
      id: KUALI_RRSS_DOCUMENT_SCREEN,
      system: "kuali",
      label: "Kuali RRSS Separation Request Form document",
      searchTerms: ["kuali rrss separation request document screen"],
      sensitivity: "restricted",
      verification: identityVerification(IDENTITY_SCENARIO, EID_PORT_KEY),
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
      verification: identityVerification(IDENTITY_SCENARIO, EID_PORT_KEY),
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
      verification: identityVerification(IDENTITY_SCENARIO, EID_PORT_KEY),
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
      verification: identityVerification(IDENTITY_SCENARIO, EID_PORT_KEY),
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
