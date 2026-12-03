import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { DateOnlySchema, ScenarioIdSchema } from "../../../../rules/identity/ids.js";
import {
  UCPATH_SS_SMART_HR_APPROVAL_STATUS,
  UCPATH_SS_SMART_HR_APPROVAL_STATUS_DISPLAY,
  UCPATH_SS_SMART_HR_RECEIPT_DISPLAY,
  UCPATH_SS_SMART_HR_TRANSACTION_READY,
  UCPATH_SS_SMART_HR_TRANSACTION_RECEIPT,
  UCPATH_SS_SMART_HR_TRANSACTION_SCREEN,
} from "../../../../models/ui/ucpath-ss-smart-hr.js";

const SS_SMART_HR_FIXTURE_EVIDENCE = "tests/support/fixtures/ui/ucpath/ss-smart-hr.fixture.json";
const SS_SMART_HR_LIVE_EVIDENCE = "tests/support/fixtures/ui/ucpath/ss-smart-hr.live.json";
const RECEIPT_SCENARIO = "ui/ucpath-ss-smart-hr-transaction-receipt";
const RECEIPT_PORT_KEY = "ssSmartHRTransactions.transactionResultRow()";
const APPROVAL_STATUS_PORT_KEY = "ssSmartHRTransactions.approvalStatusSelect()";

function receiptVerification(legacyKey: string) {
  return {
    verifiedAt: DateOnlySchema.parse("2026-08-04"),
    fixtureEvidenceRef: SS_SMART_HR_FIXTURE_EVIDENCE,
    liveReadOnlyEvidenceRef: SS_SMART_HR_LIVE_EVIDENCE,
    scenarios: [ScenarioIdSchema.parse(RECEIPT_SCENARIO)],
    portMapRows: [{ system: "ucpath" as const, legacyKey }],
  };
}

export const UCPATH_SMART_HR_RECEIPT_ROWS = deepFreeze({
  screens: [
    {
      id: UCPATH_SS_SMART_HR_TRANSACTION_SCREEN,
      system: "ucpath",
      label: "SS Smart HR transaction detail",
      searchTerms: ["ucpath ss smart hr transaction detail screen"],
      sensitivity: "restricted",
      verification: receiptVerification(RECEIPT_PORT_KEY),
    },
  ],
  elements: [
    {
      id: UCPATH_SS_SMART_HR_RECEIPT_DISPLAY,
      system: "ucpath",
      screen: UCPATH_SS_SMART_HR_TRANSACTION_SCREEN,
      label: "SS Smart HR transaction receipt display",
      searchTerms: ["ucpath ss smart hr transaction id receipt display"],
      role: "display",
      effect: "observe",
      sensitivity: "restricted",
      valueType: "text",
      // SS Smart HR renders top-level without a content iframe.
      scope: "page",
      // The receipt is a bare span without a role/name anchor; use its record-field ID.
      locator: { kind: "css", selector: "#UC_SS_TRANSACT_UC_TRANSACT_ID" },
      requiredStates: [UCPATH_SS_SMART_HR_TRANSACTION_READY],
      verification: receiptVerification(RECEIPT_PORT_KEY),
      selectorKey: RECEIPT_PORT_KEY,
      supersedes: [],
    },
    {
      id: UCPATH_SS_SMART_HR_APPROVAL_STATUS_DISPLAY,
      system: "ucpath",
      screen: UCPATH_SS_SMART_HR_TRANSACTION_SCREEN,
      label: "SS Smart HR transaction approval status display",
      searchTerms: ["ucpath ss smart hr transaction approval status display"],
      role: "display",
      effect: "observe",
      sensitivity: "restricted",
      valueType: "text",
      scope: "page",

      locator: { kind: "css", selector: "#UC_SS_TRANSACT_APPR_STATUS" },
      requiredStates: [UCPATH_SS_SMART_HR_TRANSACTION_READY],
      verification: receiptVerification(APPROVAL_STATUS_PORT_KEY),
      selectorKey: APPROVAL_STATUS_PORT_KEY,
      supersedes: [],
    },
  ],
  states: [
    {
      id: UCPATH_SS_SMART_HR_TRANSACTION_READY,
      system: "ucpath",
      screen: UCPATH_SS_SMART_HR_TRANSACTION_SCREEN,
      label: "SS Smart HR transaction detail ready",
      searchTerms: ["ucpath ss smart hr transaction detail ready state"],
      sensitivity: "restricted",
      // Unknown transaction IDs render the ordinary search page; require number and status detail anchors.
      evidence: [
        { kind: "visible", element: UCPATH_SS_SMART_HR_RECEIPT_DISPLAY },
        { kind: "visible", element: UCPATH_SS_SMART_HR_APPROVAL_STATUS_DISPLAY },
      ],

      timeoutMs: 30_000,
      verification: receiptVerification(RECEIPT_PORT_KEY),
    },
  ],
  observations: [
    {
      id: UCPATH_SS_SMART_HR_TRANSACTION_RECEIPT,
      system: "ucpath",
      screen: UCPATH_SS_SMART_HR_TRANSACTION_SCREEN,
      label: "UCPath Smart HR transaction receipt",
      searchTerms: ["authoritative ucpath smart hr transaction receipt number"],
      sensitivity: "restricted",
      valueType: "text",
      read: { kind: "element-text", element: UCPATH_SS_SMART_HR_RECEIPT_DISPLAY, valueType: "text" },
      // Approval-strip text is not subject proof; this observation reports completion only.
      authoritativeFor: ["completion"],
      verification: receiptVerification(RECEIPT_PORT_KEY),
    },
    {
      id: UCPATH_SS_SMART_HR_APPROVAL_STATUS,
      system: "ucpath",
      screen: UCPATH_SS_SMART_HR_TRANSACTION_SCREEN,
      label: "UCPath Smart HR transaction approval status",
      searchTerms: ["authoritative ucpath smart hr transaction approval status"],
      sensitivity: "restricted",
      valueType: "text",
      read: {
        kind: "element-text",
        element: UCPATH_SS_SMART_HR_APPROVAL_STATUS_DISPLAY,
        valueType: "text",
      },
      // Denied and pushed-back transactions also have T IDs; verify status alongside the number.
      authoritativeFor: ["completion"],
      verification: receiptVerification(APPROVAL_STATUS_PORT_KEY),
    },
  ],
  scenarios: [
    {
      id: RECEIPT_SCENARIO,
      kind: "ui-verification",
      title: "A UCPath Smart HR transaction exposes an exact receipt AND its approval status",
      system: "ucpath",
      semanticIds: [
        UCPATH_SS_SMART_HR_RECEIPT_DISPLAY,
        UCPATH_SS_SMART_HR_APPROVAL_STATUS_DISPLAY,
        UCPATH_SS_SMART_HR_TRANSACTION_READY,
        UCPATH_SS_SMART_HR_TRANSACTION_RECEIPT,
        UCPATH_SS_SMART_HR_APPROVAL_STATUS,
      ],
      fixtureEvidenceRef: SS_SMART_HR_FIXTURE_EVIDENCE,
      liveReadOnlyEvidenceRef: SS_SMART_HR_LIVE_EVIDENCE,
      assertions: ["recipe-resolves", "exactly-one-visible"],
    },
  ],
});
