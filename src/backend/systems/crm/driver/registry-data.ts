import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { DateOnlySchema, ScenarioIdSchema } from "../../../../rules/identity/ids.js";
import { CRM_ONBOARDING_DISPLAYED_EID, CRM_ONBOARDING_HISTORY_READY, CRM_ONBOARDING_HISTORY_ROWS, CRM_ONBOARDING_HISTORY_SCREEN,
  CRM_ONBOARDING_RECORD_FIELD_VALUE, CRM_ONBOARDING_RECORD_READY, CRM_ONBOARDING_RECORD_SCREEN, CRM_ONBOARDING_SEARCH_EMPTY,
  CRM_ONBOARDING_SEARCH_READY, CRM_ONBOARDING_SEARCH_RESULT_NAME_LINK, CRM_ONBOARDING_SEARCH_RESULT_ROW_CELLS,
  CRM_ONBOARDING_SEARCH_RESULT_ROWS, CRM_ONBOARDING_SEARCH_SCREEN } from "../../../../models/ui/crm-onboarding.js";

import { CrmUiRegistrySchema } from "./registry-schema.js";
const FIXTURE_EVIDENCE = "tests/support/fixtures/ui/crm/onboarding.fixture.json";
const LIVE_EVIDENCE = "tests/support/fixtures/ui/crm/onboarding.live.json";
const SEARCH_SCENARIO = "ui/crm-onboarding-search-results";
const RECORD_SCENARIO = "ui/crm-onboarding-record-identity";
const HISTORY_SCENARIO = "ui/crm-onboarding-history-transitions";

const SEARCH_ROWS_PORT_KEY = "search.resultRows()";
const SEARCH_CELLS_PORT_KEY = "search.resultRowCells()";
const SEARCH_LINK_PORT_KEY = "search.resultRowNameLink()";
const RECORD_FIELD_PORT_KEY = "record.thLabelFollowingTd()";
const HISTORY_ROWS_PORT_KEY = "onboardingHistory.historyRows()";

function verification(scenario: string, legacyKey: string) {
  return {
    verifiedAt: DateOnlySchema.parse("2026-08-02"),
    fixtureEvidenceRef: FIXTURE_EVIDENCE,
    liveReadOnlyEvidenceRef: LIVE_EVIDENCE,
    scenarios: [ScenarioIdSchema.parse(scenario)],
    portMapRows: [{ system: "crm" as const, legacyKey }],
  };
}

export const CRM_UI_REGISTRY = deepFreeze(CrmUiRegistrySchema.parse({
  system: "crm",
  screens: [
    {
      id: CRM_ONBOARDING_SEARCH_SCREEN,
      system: "crm",
      label: "CRM onboarding search results",
      searchTerms: ["crm onboarding search screen"],
      sensitivity: "hr",
      verification: verification(SEARCH_SCENARIO, SEARCH_ROWS_PORT_KEY),
    },
    {
      id: CRM_ONBOARDING_RECORD_SCREEN,
      system: "crm",
      label: "CRM onboarding record",
      searchTerms: ["crm onboarding record screen"],
      sensitivity: "hr",
      verification: verification(RECORD_SCENARIO, RECORD_FIELD_PORT_KEY),
    },
    {
      id: CRM_ONBOARDING_HISTORY_SCREEN,
      system: "crm",
      label: "CRM onboarding history",
      searchTerms: ["crm onboarding history screen"],
      sensitivity: "hr",
      verification: verification(HISTORY_SCENARIO, HISTORY_ROWS_PORT_KEY),
    },
  ],
  elements: [
    {
      id: CRM_ONBOARDING_SEARCH_RESULT_ROWS,
      system: "crm",
      screen: CRM_ONBOARDING_SEARCH_SCREEN,
      label: "Onboarding search result rows",
      searchTerms: ["crm onboarding result rows"],
      role: "grid",
      effect: "observe",
      sensitivity: "hr",
      locator: { kind: "css", selector: "table tbody tr" },
      requiredStates: [CRM_ONBOARDING_SEARCH_READY],
      verification: verification(SEARCH_SCENARIO, SEARCH_ROWS_PORT_KEY),
      selectorKey: SEARCH_ROWS_PORT_KEY,
      supersedes: [],
    },
    {
      id: CRM_ONBOARDING_SEARCH_RESULT_ROW_CELLS,
      system: "crm",
      screen: CRM_ONBOARDING_SEARCH_SCREEN,
      label: "Onboarding search result row cells",
      searchTerms: ["crm onboarding result row cells"],
      role: "row",
      effect: "observe",
      sensitivity: "hr",
      locator: {
        kind: "row-cells",
        rowElement: CRM_ONBOARDING_SEARCH_RESULT_ROWS,
        selector: ":scope > td",
      },
      requiredStates: [CRM_ONBOARDING_SEARCH_READY],
      verification: verification(SEARCH_SCENARIO, SEARCH_CELLS_PORT_KEY),
      selectorKey: SEARCH_CELLS_PORT_KEY,
      supersedes: [],
    },
    {
      id: CRM_ONBOARDING_SEARCH_RESULT_NAME_LINK,
      system: "crm",
      screen: CRM_ONBOARDING_SEARCH_SCREEN,
      label: "Onboarding search result name link",
      searchTerms: ["crm onboarding result name link"],
      role: "link",
      effect: "navigate",
      sensitivity: "hr",
      locator: {
        kind: "row-name-link",
        rowElement: CRM_ONBOARDING_SEARCH_RESULT_ROWS,
        selector: ":scope > td:first-child a",
      },
      requiredStates: [CRM_ONBOARDING_SEARCH_READY],
      verification: verification(SEARCH_SCENARIO, SEARCH_LINK_PORT_KEY),
      selectorKey: SEARCH_LINK_PORT_KEY,
      supersedes: [],
    },
    {
      id: CRM_ONBOARDING_RECORD_FIELD_VALUE,
      system: "crm",
      screen: CRM_ONBOARDING_RECORD_SCREEN,
      label: "Onboarding record labeled field value",
      searchTerms: ["crm onboarding labeled record field"],
      role: "display",
      effect: "observe",
      sensitivity: "restricted",
      locator: {
        kind: "label-following-cell",
        labelCell: "th",
        valueSelector: "xpath=following-sibling::td[1]",
      },
      requiredStates: [CRM_ONBOARDING_RECORD_READY],
      verification: verification(RECORD_SCENARIO, RECORD_FIELD_PORT_KEY),
      selectorKey: RECORD_FIELD_PORT_KEY,
      supersedes: [],
    },
    {
      id: CRM_ONBOARDING_HISTORY_ROWS,
      system: "crm",
      screen: CRM_ONBOARDING_HISTORY_SCREEN,
      label: "Onboarding history rows",
      searchTerms: ["crm onboarding history rows"],
      role: "grid",
      effect: "observe",
      sensitivity: "restricted",
      locator: { kind: "css", selector: "table.detailList tr" },
      requiredStates: [CRM_ONBOARDING_HISTORY_READY],
      verification: verification(HISTORY_SCENARIO, HISTORY_ROWS_PORT_KEY),
      selectorKey: HISTORY_ROWS_PORT_KEY,
      supersedes: [],
    },
  ],
  states: [
    {
      id: CRM_ONBOARDING_SEARCH_READY,
      system: "crm",
      screen: CRM_ONBOARDING_SEARCH_SCREEN,
      label: "CRM onboarding search results ready",
      searchTerms: ["crm onboarding search ready state"],
      sensitivity: "hr",
      evidence: [
        { kind: "url-path", path: "/hr/ONB_SearchOnboardings" },
        { kind: "heading", name: "Search Results", exact: true },
      ],
      timeoutMs: 30_000,
      verification: verification(SEARCH_SCENARIO, SEARCH_ROWS_PORT_KEY),
    },
    {
      id: CRM_ONBOARDING_SEARCH_EMPTY,
      system: "crm",
      screen: CRM_ONBOARDING_SEARCH_SCREEN,
      label: "CRM onboarding search has no results",
      searchTerms: ["crm onboarding no search results state"],
      sensitivity: "hr",
      evidence: [
        { kind: "url-path", path: "/hr/ONB_SearchOnboardings" },
        { kind: "heading", name: "No search results were found.", exact: true },
      ],
      timeoutMs: 30_000,
      verification: verification(SEARCH_SCENARIO, SEARCH_ROWS_PORT_KEY),
    },
    {
      id: CRM_ONBOARDING_RECORD_READY,
      system: "crm",
      screen: CRM_ONBOARDING_RECORD_SCREEN,
      label: "CRM onboarding record identity ready",
      searchTerms: ["crm onboarding record identity ready state"],
      sensitivity: "restricted",
      evidence: [
        { kind: "url-path", path: "/hr/ONB_ViewOnboarding" },
        { kind: "element", element: CRM_ONBOARDING_RECORD_FIELD_VALUE },
      ],
      timeoutMs: 30_000,
      verification: verification(RECORD_SCENARIO, RECORD_FIELD_PORT_KEY),
    },
    {
      id: CRM_ONBOARDING_HISTORY_READY,
      system: "crm",
      screen: CRM_ONBOARDING_HISTORY_SCREEN,
      label: "CRM onboarding history ready",
      searchTerms: ["crm onboarding history ready state"],
      sensitivity: "restricted",
      evidence: [
        { kind: "url-path", path: "/hr/ONB_ShowOnboardingHistory" },
        { kind: "element", element: CRM_ONBOARDING_HISTORY_ROWS },
      ],
      timeoutMs: 30_000,
      verification: verification(HISTORY_SCENARIO, HISTORY_ROWS_PORT_KEY),
    },
  ],
  observations: [
    {
      id: CRM_ONBOARDING_DISPLAYED_EID,
      system: "crm",
      screen: CRM_ONBOARDING_RECORD_SCREEN,
      label: "Displayed CRM onboarding EID",
      searchTerms: ["authoritative crm onboarding displayed eid"],
      sensitivity: "restricted",
      valueType: "eid",
      read: {
        kind: "labeled-field",
        element: CRM_ONBOARDING_RECORD_FIELD_VALUE,
        label: "UCPath Employee ID",
        valueType: "eid",
      },
      authoritativeFor: ["subject", "page-state"],
      verification: verification(RECORD_SCENARIO, RECORD_FIELD_PORT_KEY),
    },
  ],
  scenarios: [
    {
      id: SEARCH_SCENARIO,
      kind: "ui-verification",
      title: "CRM onboarding search rows and verified empty state resolve",
      system: "crm",
      semanticIds: [
        CRM_ONBOARDING_SEARCH_RESULT_ROWS,
        CRM_ONBOARDING_SEARCH_RESULT_ROW_CELLS,
        CRM_ONBOARDING_SEARCH_RESULT_NAME_LINK,
        CRM_ONBOARDING_SEARCH_READY,
        CRM_ONBOARDING_SEARCH_EMPTY,
      ],
      fixtureEvidenceRef: FIXTURE_EVIDENCE,
      liveReadOnlyEvidenceRef: LIVE_EVIDENCE,
      assertions: ["recipe-resolves", "exactly-one-visible"],
    },
    {
      id: RECORD_SCENARIO,
      kind: "ui-verification",
      title: "CRM onboarding record exposes an authoritative exact EID",
      system: "crm",
      semanticIds: [
        CRM_ONBOARDING_RECORD_FIELD_VALUE,
        CRM_ONBOARDING_RECORD_READY,
        CRM_ONBOARDING_DISPLAYED_EID,
      ],
      fixtureEvidenceRef: FIXTURE_EVIDENCE,
      liveReadOnlyEvidenceRef: LIVE_EVIDENCE,
      assertions: ["recipe-resolves", "displayed-eid-equals-query"],
    },
    {
      id: HISTORY_SCENARIO,
      kind: "ui-verification",
      title: "CRM onboarding history exposes exact five-cell transitions",
      system: "crm",
      semanticIds: [CRM_ONBOARDING_HISTORY_ROWS, CRM_ONBOARDING_HISTORY_READY],
      fixtureEvidenceRef: FIXTURE_EVIDENCE,
      liveReadOnlyEvidenceRef: LIVE_EVIDENCE,
      assertions: ["recipe-resolves", "exactly-one-visible"],
    },
  ],
}));
