import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { DateOnlySchema, ScenarioIdSchema } from "../../../../rules/identity/ids.js";
import { KUALI_RRSS_DOCUMENT_READY, KUALI_RRSS_DOCUMENT_SCREEN, KUALI_RRSS_SAVE_BUTTON, KUALI_RRSS_TIMEKEEPER_FIELD } from "../../../../models/ui/kuali-rrss-document.js";
import { KUALI_RRSS_DEPARTMENT_FIELD, KUALI_RRSS_FINAL_PAY_STUDENT_RADIO, KUALI_RRSS_SUBMITTED_TEMPLATE_CHECKBOX, KUALI_RRSS_TERMINATION_EFF_DATE_FIELD, KUALI_RRSS_TRANSACTION_NUMBER_FIELD } from "../../../../models/ui/kuali-separation-document.js";
import {
  KUALI_RRSS_DISPLAYED_TRANSACTION_NUMBER,
  KUALI_RRSS_FINALIZATION_STAGED,
} from "../../../../models/ui/kuali-separation-finalization.js";
import { FIXTURE_EVIDENCE, LIVE_EVIDENCE, KUALI_RRSS_SPACE_ID, verification } from "./rrss-identity-ui-registry.js";
import { READ_FIXTURE_EVIDENCE, READ_LIVE_EVIDENCE, READ_VERIFIED_AT } from "./rrss-read-ui-registry.js";

const SHARED_FINALIZATION_CONTROLS_SCENARIO = "ui/kuali-rrss-shared-finalization-controls";

// Structural finalization evidence is not proof that controls accept writes.
const FINALIZATION_SURFACE_SCENARIO = "ui/kuali-rrss-finalization-write-surface";

const TIMEKEEPER_PORT_KEY = "timekeeperTasks.timekeeperName()";

const SAVE_PORT_KEY = "save.navbarSaveButton()";

/** The finalization write surface, against the read surface's evidence pair. */
function finalizationVerification(legacyKey: string) {
  return {
    verifiedAt: DateOnlySchema.parse(READ_VERIFIED_AT),
    fixtureEvidenceRef: READ_FIXTURE_EVIDENCE,
    liveReadOnlyEvidenceRef: READ_LIVE_EVIDENCE,
    scenarios: [ScenarioIdSchema.parse(FINALIZATION_SURFACE_SCENARIO)],
    portMapRows: [{ system: "kuali" as const, legacyKey }],
  };
}

export const KUALI_RRSS_FINALIZATION_ROWS = deepFreeze({
  controls: [
    {
      id: KUALI_RRSS_TIMEKEEPER_FIELD,
      system: "kuali",
      screen: KUALI_RRSS_DOCUMENT_SCREEN,
      label: "RRSS document timekeeper name field",
      searchTerms: ["kuali rrss document timekeeper name field"],
      role: "field",
      effect: "prepare",
      sensitivity: "hr",
      locator: { kind: "role-exact-name", role: "textbox", name: "Timekeeper Name:*", exact: true },
      requiredStates: [KUALI_RRSS_DOCUMENT_READY, KUALI_RRSS_FINALIZATION_STAGED],
      verification: verification(SHARED_FINALIZATION_CONTROLS_SCENARIO, TIMEKEEPER_PORT_KEY),
      selectorKey: TIMEKEEPER_PORT_KEY,
      supersedes: [],
    },
    {
      id: KUALI_RRSS_SAVE_BUTTON,
      system: "kuali",
      screen: KUALI_RRSS_DOCUMENT_SCREEN,
      label: "RRSS document Save button",
      searchTerms: ["kuali rrss document save button external commit"],
      role: "button",
      effect: "external-commit",
      sensitivity: "restricted",
      locator: { kind: "role-exact-name", role: "button", name: "Save", exact: true },
      requiredStates: [KUALI_RRSS_FINALIZATION_STAGED],
      verification: verification(SHARED_FINALIZATION_CONTROLS_SCENARIO, SAVE_PORT_KEY),
      selectorKey: SAVE_PORT_KEY,
      supersedes: [],
    },
  ],
  states: [
    {
      id: KUALI_RRSS_FINALIZATION_STAGED,
      system: "kuali",
      screen: KUALI_RRSS_DOCUMENT_SCREEN,
      label: "RRSS separation document with an unsaved staged finalization",
      searchTerms: ["kuali rrss document finalization staged state"],
      sensitivity: "restricted",

      evidence: [
        { kind: "action-view-url", space: KUALI_RRSS_SPACE_ID },
        { kind: "document-number-heading", level: 1 },
        { kind: "element", element: KUALI_RRSS_TERMINATION_EFF_DATE_FIELD },
        { kind: "element", element: KUALI_RRSS_DEPARTMENT_FIELD },
        { kind: "element", element: KUALI_RRSS_TRANSACTION_NUMBER_FIELD },
        { kind: "element", element: KUALI_RRSS_SUBMITTED_TEMPLATE_CHECKBOX },
        { kind: "element", element: KUALI_RRSS_FINAL_PAY_STUDENT_RADIO },
        { kind: "element", element: KUALI_RRSS_SAVE_BUTTON },
      ],
      timeoutMs: 30_000,
      verification: finalizationVerification("transactionResults.transactionNumber()"),
    },
  ],
  observations: [
    {
      id: KUALI_RRSS_DISPLAYED_TRANSACTION_NUMBER,
      system: "kuali",
      screen: KUALI_RRSS_DOCUMENT_SCREEN,
      label: "Displayed RRSS document transaction number",
      searchTerms: ["authoritative kuali rrss displayed transaction number"],
      sensitivity: "hr",
      valueType: "text",
      read: {
        kind: "input-value",
        element: KUALI_RRSS_TRANSACTION_NUMBER_FIELD,
        trim: true,
        valueType: "text",
      },

      authoritativeFor: ["completion"],
      verification: finalizationVerification("transactionResults.transactionNumber()"),
    },
  ],
  controlsScenarios: [
    {
      id: SHARED_FINALIZATION_CONTROLS_SCENARIO,
      kind: "ui-verification",
      title: "The Kuali finalization controls resolve to exactly one timekeeper field and one Save",
      system: "kuali",
      semanticIds: [
        KUALI_RRSS_TIMEKEEPER_FIELD,
        KUALI_RRSS_SAVE_BUTTON,
      ],
      fixtureEvidenceRef: FIXTURE_EVIDENCE,
      liveReadOnlyEvidenceRef: LIVE_EVIDENCE,
      assertions: ["recipe-resolves", "exactly-one-visible"],
    },
  ],
  scenarios: [
    {
      id: FINALIZATION_SURFACE_SCENARIO,
      kind: "ui-verification",
      title: "The Kuali finalization write surface names one staged state and one completion read",
      system: "kuali",
      semanticIds: [KUALI_RRSS_FINALIZATION_STAGED, KUALI_RRSS_DISPLAYED_TRANSACTION_NUMBER],
      fixtureEvidenceRef: READ_FIXTURE_EVIDENCE,
      liveReadOnlyEvidenceRef: READ_LIVE_EVIDENCE,
      assertions: ["recipe-resolves"],
    },
  ],
});
