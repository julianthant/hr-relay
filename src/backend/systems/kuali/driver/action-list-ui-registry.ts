import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { DateOnlySchema, ScenarioIdSchema } from "../../../../rules/identity/ids.js";
import {
  KUALI_ACTION_LIST_DOCUMENT_LINK,
  KUALI_ACTION_LIST_MATCHED_NUMBER,
  KUALI_ACTION_LIST_READY,
  KUALI_ACTION_LIST_SCREEN,
  KUALI_ACTION_LIST_SEARCH_GO_BUTTON,
  KUALI_ACTION_LIST_SEARCH_INPUT,
} from "../../../../models/ui/kuali-action-list.js";
import { KUALI_RRSS_SPACE_ID } from "./rrss-identity-ui-registry.js";

const ACTION_LIST_VERIFIED_AT = "2026-08-20";

const ACTION_LIST_FIXTURE_EVIDENCE = "tests/support/fixtures/ui/kuali/action-list.fixture.json";

const ACTION_LIST_LIVE_EVIDENCE = "tests/support/fixtures/ui/kuali/action-list.live.json";

const ACTION_LIST_SCENARIO = "ui/kuali-action-list-resolve-surface";

const ACTION_LIST_SEARCH_PORT_KEY = "actionList.searchInput()";

const ACTION_LIST_GO_PORT_KEY = "actionList.searchGoButton()";

const ACTION_LIST_DOC_LINK_PORT_KEY = "actionList.docLink()";

function actionListVerification(legacyKey: string) {
  return {
    verifiedAt: DateOnlySchema.parse(ACTION_LIST_VERIFIED_AT),
    fixtureEvidenceRef: ACTION_LIST_FIXTURE_EVIDENCE,
    liveReadOnlyEvidenceRef: ACTION_LIST_LIVE_EVIDENCE,
    scenarios: [ScenarioIdSchema.parse(ACTION_LIST_SCENARIO)],
    portMapRows: [{ system: "kuali" as const, legacyKey }],
  };
}

export const KUALI_ACTION_LIST_ROWS = deepFreeze({
  screens: [
    {
      id: KUALI_ACTION_LIST_SCREEN,
      system: "kuali",
      label: "Kuali Build Action List",
      searchTerms: ["kuali build action list screen"],
      sensitivity: "restricted",
      verification: actionListVerification(ACTION_LIST_SEARCH_PORT_KEY),
    },
  ],
  elements: [
    {
      id: KUALI_ACTION_LIST_SEARCH_INPUT,
      system: "kuali",
      screen: KUALI_ACTION_LIST_SCREEN,
      label: "Action List search box",
      searchTerms: ["kuali action list search box filter document number"],
      role: "field",
      effect: "observe",
      sensitivity: "public",
      locator: { kind: "role-exact-name", role: "textbox", name: "Search", exact: true },
      requiredStates: [KUALI_ACTION_LIST_READY],
      verification: actionListVerification(ACTION_LIST_SEARCH_PORT_KEY),
      selectorKey: ACTION_LIST_SEARCH_PORT_KEY,
      supersedes: [],
    },
    {
      id: KUALI_ACTION_LIST_SEARCH_GO_BUTTON,
      system: "kuali",
      screen: KUALI_ACTION_LIST_SCREEN,
      label: "Action List search GO button",
      searchTerms: ["kuali action list search go submit button"],
      role: "button",
      effect: "observe",
      sensitivity: "public",
      locator: { kind: "role-exact-name", role: "button", name: "GO", exact: true },
      requiredStates: [KUALI_ACTION_LIST_READY],
      verification: actionListVerification(ACTION_LIST_GO_PORT_KEY),
      selectorKey: ACTION_LIST_GO_PORT_KEY,
      supersedes: [],
    },
    {
      id: KUALI_ACTION_LIST_DOCUMENT_LINK,
      system: "kuali",
      screen: KUALI_ACTION_LIST_SCREEN,
      label: "Action List document link for one document number",
      searchTerms: ["kuali action list document link exact anchored number"],
      role: "link",
      effect: "observe",
      sensitivity: "public",
      locator: { kind: "role-anchored-value-name", role: "link", valueKind: "document-number" },
      requiredStates: [KUALI_ACTION_LIST_READY],
      verification: actionListVerification(ACTION_LIST_DOC_LINK_PORT_KEY),
      selectorKey: ACTION_LIST_DOC_LINK_PORT_KEY,
      supersedes: [],
    },
  ],
  states: [
    {
      id: KUALI_ACTION_LIST_READY,
      system: "kuali",
      screen: KUALI_ACTION_LIST_SCREEN,
      label: "Action List loaded and filterable",
      searchTerms: ["kuali action list ready state"],
      sensitivity: "restricted",

      evidence: [
        { kind: "action-list-url", space: KUALI_RRSS_SPACE_ID },
        { kind: "element", element: KUALI_ACTION_LIST_SEARCH_INPUT },
        { kind: "element", element: KUALI_ACTION_LIST_SEARCH_GO_BUTTON },
      ],

      timeoutMs: 30_000,
      verification: actionListVerification(ACTION_LIST_SEARCH_PORT_KEY),
    },
  ],
  observations: [
    {
      id: KUALI_ACTION_LIST_MATCHED_NUMBER,
      system: "kuali",
      screen: KUALI_ACTION_LIST_SCREEN,
      label: "Action List matched document number",
      searchTerms: ["authoritative kuali action list matched document number"],
      sensitivity: "public",
      valueType: "document-number",
      read: {
        kind: "action-list-matched-link-name",
        element: KUALI_ACTION_LIST_DOCUMENT_LINK,
        trim: true,
        valueType: "document-number",
      },
      // Bind document identity to the matched link's anchored name, never the action ID being discovered.
      authoritativeFor: ["subject"],
      verification: actionListVerification(ACTION_LIST_DOC_LINK_PORT_KEY),
    },
  ],
  scenarios: [
    {
      id: ACTION_LIST_SCENARIO,
      kind: "ui-verification",
      title: "The Kuali Action List resolves one document number to exactly one action",
      system: "kuali",
      semanticIds: [
        KUALI_ACTION_LIST_SCREEN,
        KUALI_ACTION_LIST_SEARCH_INPUT,
        KUALI_ACTION_LIST_SEARCH_GO_BUTTON,
        KUALI_ACTION_LIST_DOCUMENT_LINK,
        KUALI_ACTION_LIST_READY,
        KUALI_ACTION_LIST_MATCHED_NUMBER,
      ],
      fixtureEvidenceRef: ACTION_LIST_FIXTURE_EVIDENCE,
      liveReadOnlyEvidenceRef: ACTION_LIST_LIVE_EVIDENCE,
      // Kuali publishes two links per document; require one distinct action ID, not one link.
      assertions: ["recipe-resolves"],
    },
  ],
});
