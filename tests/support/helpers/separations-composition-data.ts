import { ucpathPendingSweepIdempotencyKey } from "../../../src/models/systems/ucpath/delete-pending-terminations.js";
import { kualiFinalizationIdempotencyKey } from "../../../src/models/systems/kuali/save-separation-finalization.js";
import { SeparationsVerifyIdentityApproval } from "../../../src/models/workflows/separations/verify-identity-approval.js";
import { EidSchema, FingerprintSchema, IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { buildFinalizationComments } from "../../../src/rules/separations/separation-dates.js";
import { kualiFinalizationFields, type KualiFinalizationFields, type KualiFinalizationVariables } from "../../../src/models/ui/kuali-separation-finalization.js";
import type { UcpathTransactionRow } from "../../../src/models/ui/ucpath-smart-hr-termination.js";
import { isUcpathTerminationInProgress } from "../../../src/models/ui/ucpath-smart-hr-termination.js";
import { UUID_2, UUID_3, CONFIG_SNAPSHOT } from "../fixtures/phase1c-contract-fixtures.js";

export const COMPOSITION_WORKFLOW_ID = "separations";
export const COMPOSITION_ACTION_ID = "0123456789abcdef01234567";
export const COMPOSITION_DOCUMENT = "4444";
export const COMPOSITION_EID = EidSchema.parse("10800000");
export const COMPOSITION_OTHER_EID = EidSchema.parse("10800001");
export const COMPOSITION_UCPATH_NAME = "Deterministic Person";
export const COMPOSITION_DOCUMENT_NAME = "Person, Deterministic";
export const COMPOSITION_TIMEKEEPER = "Deterministic Timekeeper";

export const COMPOSITION_TIMEKEEPER_INITIALS = "TQ";
export const COMPOSITION_RECEIPT = "T009000001";
export const COMPOSITION_WORKER_ID = "separations-worker-1";
export const COMPOSITION_RUN_ID = UUID_2;
export const COMPOSITION_ITEM_ID = UUID_3;
export const COMPOSITION_NOW = "2026-08-14T10:00:00.000Z";
export const COMPOSITION_CONFIG_FINGERPRINT = FingerprintSchema.parse(CONFIG_SNAPSHOT.fingerprint);

export const SWEEP_NODE = "clear-pending";
export const TERMINATION_NODE = "file-termination";
export const FINALIZE_NODE = "finalize-kuali";

export const COMPOSITION_KUALI_LDW = "06/12/2026";
export const COMPOSITION_LAST_DAY_WORKED = "06/12/2026";
export const COMPOSITION_SEPARATION_DATE = "06/19/2026";
export const COMPOSITION_EFFECTIVE_DATE = "06/20/2026";
export const COMPOSITION_AS_OF_DATE = "08/14/2026";
export const COMPOSITION_DEPARTMENT_OPTION = "000412 - Housing/Dining/Hospitality";
export const COMPOSITION_EXISTING_COMMENTS = "";

const COMPOSITION_DATE_CHANGE_COMMENTS =
  `Updated Separation Date from ${COMPOSITION_KUALI_LDW} to ${COMPOSITION_SEPARATION_DATE} `
  + `per Kronos timesheet. -${COMPOSITION_TIMEKEEPER_INITIALS}`;

const COMPOSITION_TERMINATION_COMMENTS =
  `Termination eff ${COMPOSITION_EFFECTIVE_DATE}. Last Day Worked ${COMPOSITION_LAST_DAY_WORKED}. `
  + `Holiday Pay on ${COMPOSITION_SEPARATION_DATE}. Kuali form #${COMPOSITION_DOCUMENT}.`;

const COMPOSITION_FINALIZATION_COMMENTS = buildFinalizationComments({
  existingComments: COMPOSITION_EXISTING_COMMENTS,
  dateChangeComments: COMPOSITION_DATE_CHANGE_COMMENTS,
  documentNumber: COMPOSITION_DOCUMENT,
  transactionNumber: COMPOSITION_RECEIPT,
  initials: COMPOSITION_TIMEKEEPER_INITIALS,
  asOfDate: COMPOSITION_AS_OF_DATE,
});

export const COMPOSITION_VARIABLES: KualiFinalizationVariables = Object.freeze({
  department: COMPOSITION_DEPARTMENT_OPTION,
  payrollTitleCode: "004921",
  payrollTitle: "STDT 2",
  timekeeperName: COMPOSITION_TIMEKEEPER,
  lastDayWorked: COMPOSITION_LAST_DAY_WORKED,
  separationDate: COMPOSITION_SEPARATION_DATE,
  terminationEffectiveDate: COMPOSITION_EFFECTIVE_DATE,
  transactionNumber: COMPOSITION_RECEIPT,
  timekeeperComments: COMPOSITION_FINALIZATION_COMMENTS,
  observedExistingComments: COMPOSITION_EXISTING_COMMENTS,
});

export const COMPOSITION_FINALIZATION_FIELDS: KualiFinalizationFields =
  kualiFinalizationFields(COMPOSITION_VARIABLES);

export const COMPOSITION_RUN_INPUT = Object.freeze({
  documentNumber: COMPOSITION_DOCUMENT,
  timekeeperName: COMPOSITION_TIMEKEEPER,
  timekeeperInitials: COMPOSITION_TIMEKEEPER_INITIALS,
  searchTimeoutMs: 15_000,
});

const COMPOSITION_ACTION_HREF =
  `/build/space/5e47518b90adda9474c14adb/actions/${COMPOSITION_ACTION_ID}`;

const COMPOSITION_ACTION_RESOLUTION = Object.freeze({
  pageStateId: "kuali.action-list.ready" as const,
  documentNumber: COMPOSITION_DOCUMENT,
  actionId: COMPOSITION_ACTION_ID,
  actionHref: COMPOSITION_ACTION_HREF,
  matchedLinkCount: 2,
  observedAt: COMPOSITION_NOW,
});

export function compositionPendingSet(rows: readonly UcpathTransactionRow[]) {
  const ordered = [...rows].sort((left, right) => left.transactionId.localeCompare(right.transactionId));
  return {
    kind: "ucpath-pending-termination-set" as const,
    emplId: COMPOSITION_EID,
    eligible: ordered.filter(isUcpathTerminationInProgress),
    protected: ordered.filter((row) => !isUcpathTerminationInProgress(row)),
    observedAt: IsoInstantSchema.parse(COMPOSITION_NOW),
    source: "ss-smart-hr-detail-read" as const,
  };
}

export const SWEEP_IDEMPOTENCY_KEY = ucpathPendingSweepIdempotencyKey({
  emplId: COMPOSITION_EID,
  expectedName: COMPOSITION_UCPATH_NAME,
  observedSet: compositionPendingSet([]),
});
export const TERMINATION_IDEMPOTENCY_KEY =
  `ucpath:termination|${COMPOSITION_EID}|${COMPOSITION_EFFECTIVE_DATE}`;
export const FINALIZATION_IDEMPOTENCY_KEY = kualiFinalizationIdempotencyKey({
  actionId: COMPOSITION_ACTION_ID,
  documentNumber: COMPOSITION_DOCUMENT,
  emplId: COMPOSITION_EID,
  variables: COMPOSITION_VARIABLES,
});

export const COMPOSITION_SCOPE_OUTPUTS = Object.freeze({
  "resolve-action": COMPOSITION_ACTION_RESOLUTION,
  document: {
    timekeeper: { comments: { state: "absent" as const, reason: "the control was empty" } },
  },
  plan: { asOfDate: COMPOSITION_AS_OF_DATE },
  approval: {
    documentNumber: COMPOSITION_DOCUMENT,
    approved: {
      authority: "operator-approval",
      emplId: COMPOSITION_EID,
      chosenFrom: "checked" as const,
      evidenceDigest: "a".repeat(64),
      ucpathName: COMPOSITION_UCPATH_NAME,
      nameTier: "same" as const,
      approvalShape: "one-click" as const,
    },
    jobs: SeparationsVerifyIdentityApproval.example.jobs,
  },
  "termination-type": {
    terminationType: "No Reason Given",
    classification: "voluntary" as const,
    template: "UC_VOL_TERM" as const,
    reasonCode: "Resign - No Reason Given",
    observedOptionCount: 2,
  },
  employment: {
    rowIndex: 0,
    emplRecord: "0",
    positionNumber: "40012345",
    hrStatus: "Active",
    businessUnit: "SDCMP",
    deptId: { state: "present" as const, value: "000412" },
    department: { state: "present" as const, value: "HOUSING/DINING/HOSPITALITY" },
    payrollTitleCode: COMPOSITION_VARIABLES.payrollTitleCode,
    payrollTitle: COMPOSITION_VARIABLES.payrollTitle,
    effectiveDate: { state: "present" as const, value: "07/01/2025" },
    rowCount: 1,
  },
  "department-option": {
    option: COMPOSITION_DEPARTMENT_OPTION,
    departmentCode: "000412",
    optionDescription: "Housing/Dining/Hospitality",
    ucpathDepartment: "HOUSING/DINING/HOSPITALITY",
    observedOptionCount: 6,
  },
  dates: {
    lastDayWorked: COMPOSITION_LAST_DAY_WORKED,
    separationDate: COMPOSITION_SEPARATION_DATE,
    terminationEffectiveDate: COMPOSITION_EFFECTIVE_DATE,
    kualiLastDayWorked: COMPOSITION_KUALI_LDW,
    kualiSeparationDate: COMPOSITION_KUALI_LDW,
    lastDayWorkedChanged: false,
    separationDateChanged: true,
    latestSickDate: null,
    firstHolidayDate: COMPOSITION_SEPARATION_DATE,
    latestHolidayDate: COMPOSITION_SEPARATION_DATE,
    separationDeterminingLeave: "holiday" as const,
    unclassifiedPayCodes: ["Independence Day Observed", "Juneteenth Observed"],
    terminationComments: COMPOSITION_TERMINATION_COMMENTS,
    dateChangeComments: COMPOSITION_DATE_CHANGE_COMMENTS,
    source: "kronos-timesheet" as const,
  },
  "pending-set": compositionPendingSet([]),
  receipt: {
    transactionNumber: COMPOSITION_RECEIPT,
    approvalStatus: "Pending" as const,
    effectiveDate: COMPOSITION_EFFECTIVE_DATE,
    emplId: COMPOSITION_EID,
    displayedName: COMPOSITION_UCPATH_NAME,
    disposition: "committed" as const,
  },
  "filing-presence": {
    kind: "ucpath-termination-filing-presence" as const,
    transactionId: COMPOSITION_RECEIPT,
    emplId: COMPOSITION_EID,
    effectiveDate: COMPOSITION_EFFECTIVE_DATE,
    approvalStatus: "Pending" as const,
    displayedName: COMPOSITION_UCPATH_NAME,
    observedAt: COMPOSITION_NOW,
    source: "ss-smart-hr-detail-read" as const,
    receiptDisposition: "committed" as const,
    authority: "kuali-finalization-precondition" as const,
  },
});
