import { deepFreeze } from "../../../../rules/validation/immutability.js";
import {
  UCPATH_SS_SMART_HR_SEARCH_BUTTON,
  UCPATH_SS_SMART_HR_SEARCH_EID_INPUT,
  UCPATH_SS_SMART_HR_SEARCH_READY,
  UCPATH_SS_SMART_HR_SEARCH_SCREEN,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import {
  SMART_HR_FIXTURE_EVIDENCE,
  SMART_HR_LIVE_EVIDENCE,
  SS_EMPLID_PORT_KEY,
  terminationVerification,
} from "./smart-hr-template-ui-registry.js";

const SS_SEARCH_SCENARIO = "ui/ucpath-ss-smart-hr-search";
const SS_SEARCH_BUTTON_PORT_KEY = "ssSmartHRTransactions.searchButton()";

export const UCPATH_SMART_HR_SEARCH_ROWS = deepFreeze({
  screens: [
    {
      id: UCPATH_SS_SMART_HR_SEARCH_SCREEN,
      system: "ucpath",
      label: "SS Smart HR transaction search",
      searchTerms: ["ucpath ss smart hr transaction search screen"],
      sensitivity: "restricted",
      verification: terminationVerification(SS_SEARCH_SCENARIO, SS_SEARCH_BUTTON_PORT_KEY),
    },
  ],
  elements: [
    {
      id: UCPATH_SS_SMART_HR_SEARCH_EID_INPUT,
      system: "ucpath",
      screen: UCPATH_SS_SMART_HR_SEARCH_SCREEN,
      label: "SS Smart HR employee-id filter",
      searchTerms: ["ucpath ss smart hr empl id filter input"],
      role: "field",
      effect: "prepare",
      sensitivity: "restricted",
      valueType: "eid",
      scope: "page",
      // PeopleSoft folds the search operator into the Empl ID accessible name; use its stable structural ID.
      locator: { kind: "css", selector: "#UC_SS_TBH_DVW_EMPLID" },
      requiredStates: [UCPATH_SS_SMART_HR_SEARCH_READY],
      verification: terminationVerification(SS_SEARCH_SCENARIO, SS_EMPLID_PORT_KEY),
      portContext: "ss-smart-hr-search",
      selectorKey: SS_EMPLID_PORT_KEY,
      supersedes: [],
    },
    {
      id: UCPATH_SS_SMART_HR_SEARCH_BUTTON,
      system: "ucpath",
      screen: UCPATH_SS_SMART_HR_SEARCH_SCREEN,
      label: "SS Smart HR Search button",
      searchTerms: ["ucpath ss smart hr execute search button"],
      role: "button",
      effect: "navigate",
      sensitivity: "restricted",
      valueType: "none",
      scope: "page",
      locator: { kind: "css", selector: "#PTS_CFG_CL_WRK_PTS_SRCH_BTN" },
      requiredStates: [UCPATH_SS_SMART_HR_SEARCH_READY],
      verification: terminationVerification(SS_SEARCH_SCENARIO, SS_SEARCH_BUTTON_PORT_KEY),
      selectorKey: SS_SEARCH_BUTTON_PORT_KEY,
      supersedes: [],
    },
  ],
  states: [
    {
      id: UCPATH_SS_SMART_HR_SEARCH_READY,
      system: "ucpath",
      screen: UCPATH_SS_SMART_HR_SEARCH_SCREEN,
      label: "SS Smart HR search ready",
      searchTerms: ["ucpath ss smart hr search ready state"],
      sensitivity: "restricted",
      evidence: [{ kind: "visible", element: UCPATH_SS_SMART_HR_SEARCH_EID_INPUT }],
      timeoutMs: 30_000,
      verification: terminationVerification(SS_SEARCH_SCENARIO, SS_EMPLID_PORT_KEY),
    },
  ],
  scenarios: [
    {
      id: SS_SEARCH_SCENARIO,
      kind: "ui-verification",
      title: "UCPath SS Smart HR transaction search filter resolves",
      system: "ucpath",
      semanticIds: [
        UCPATH_SS_SMART_HR_SEARCH_SCREEN,
        UCPATH_SS_SMART_HR_SEARCH_EID_INPUT,
        UCPATH_SS_SMART_HR_SEARCH_BUTTON,
        UCPATH_SS_SMART_HR_SEARCH_READY,
      ],
      fixtureEvidenceRef: SMART_HR_FIXTURE_EVIDENCE,
      liveReadOnlyEvidenceRef: SMART_HR_LIVE_EVIDENCE,
      assertions: ["recipe-resolves", "exactly-one-visible"],
    },
  ],
});
