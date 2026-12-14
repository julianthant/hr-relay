import { currentBuildId } from "../../../src/backend/runtime/build-id.js";
import { readProfileIdentity } from "../../../src/models/config/secrets.js";
import { ProtectedInputBindingSchema } from "../../../src/models/write-safety/protected-input.js";
import { protectedSecretSource } from "./protected-secret-source.js";
import { admitProtectedInput } from "../../../src/backend/runs/start/protected-input.js";
import { CONFIG_SNAPSHOT } from "../fixtures/phase1c-contract-fixtures.js";
import { kualiFinalizationIdempotencyKey } from "../../../src/models/systems/kuali/save-separation-finalization.js";
import { SearchPersonOrgOutputSchema } from "../../../src/models/systems/ucpath/search-person-org.js";
import { EidSchema, FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { kualiFinalizationFields, type KualiFinalizationFields, type KualiFinalizationVariables } from "../../../src/models/ui/kuali-separation-finalization.js";
import { UcpathJobSummaryReadSchema } from "../../../src/models/ui/ucpath-job-summary.js";
import { SeparationsKualiFinalizationCanonicalInput, SeparationsKualiFinalizationInput } from "../../../src/workflows/separations/steps/kuali-finalization/step.js";
import { separationsKualiFinalizationDescriptor } from "./registered-workflows.js";
import { UUID_2, UUID_3 } from "../fixtures/phase1c-contract-fixtures.js";

export const FINALIZATION_ACTION_ID = "0123456789abcdef01234567";
export const FINALIZATION_DOCUMENT = "4444";
export const FINALIZATION_EID = EidSchema.parse("10800000");
export const FINALIZATION_NAME = "Deterministic Person";
export const FINALIZATION_TRANSACTION_NUMBER = "T009000001";
export const FINALIZATION_EMPL_RECORD = "0";
export const FINALIZATION_WORKFLOW_ID = "separations-kuali-finalization";
export const FINALIZATION_NODE = "finalize-kuali";
export const FINALIZATION_DEPARTMENT_NODE = "department-option";
export const FINALIZATION_WORKER_ID = `${FINALIZATION_WORKFLOW_ID}-worker-1`;
export const FINALIZATION_RUN_ID = UUID_2;
export const FINALIZATION_ITEM_ID = UUID_3;
export const FINALIZATION_NOW = "2026-08-14T10:00:00.000Z";
export const FINALIZATION_CONFIG_FINGERPRINT = FingerprintSchema.parse(CONFIG_SNAPSHOT.fingerprint);

const FINALIZATION_DEPARTMENT_OPTION =
  "000412 - Housing/Dining/Hospitality";

export const FINALIZATION_VARIABLES: KualiFinalizationVariables = Object.freeze(
  {
    department: FINALIZATION_DEPARTMENT_OPTION,
    payrollTitleCode: "004921",
    payrollTitle: "STDT 2",
    timekeeperName: "Deterministic Timekeeper",
    lastDayWorked: "06/09/2026",
    separationDate: "06/10/2026",
    terminationEffectiveDate: "06/11/2026",
    transactionNumber: FINALIZATION_TRANSACTION_NUMBER,
    timekeeperComments:
      "Termination effective date set from the reconciled separation date.",
    observedExistingComments: "",
  },
);

export const FINALIZATION_FIELDS: KualiFinalizationFields =
  kualiFinalizationFields(FINALIZATION_VARIABLES);

export const FINALIZATION_RUN_INPUT = Object.freeze({
  actionId: FINALIZATION_ACTION_ID,
  documentNumber: FINALIZATION_DOCUMENT,
  employeeName: "Person, Deterministic",
  emplId: FINALIZATION_EID,
  emplIdSource: "document-eid" as const,
  documentEid: { state: "present" as const, value: FINALIZATION_EID },
  ucpathDeptId: { state: "present" as const, value: "000412" },
  ucpathDepartment: {
    state: "present" as const,
    value: "HOUSING/DINING/HOSPITALITY",
  },
  observedDepartmentOptions: [
    "- - -",
    "000141 - Early Childhood Education Center",
    FINALIZATION_DEPARTMENT_OPTION,
    "000414 - Bookstore",
    "000422 - Triton Print & Digital Media",
    "000719 - Supply Chain Services",
  ],
  payrollTitleCode: FINALIZATION_VARIABLES.payrollTitleCode,
  payrollTitle: FINALIZATION_VARIABLES.payrollTitle,
  timekeeperName: FINALIZATION_VARIABLES.timekeeperName,
  lastDayWorked: FINALIZATION_VARIABLES.lastDayWorked,
  separationDate: FINALIZATION_VARIABLES.separationDate,
  terminationEffectiveDate: FINALIZATION_VARIABLES.terminationEffectiveDate,
  transactionNumber: FINALIZATION_VARIABLES.transactionNumber,
  transactionApprovalStatus: "Pending" as const,
  timekeeperComments: FINALIZATION_VARIABLES.timekeeperComments,
  observedExistingComments: FINALIZATION_VARIABLES.observedExistingComments,
});

export const FINALIZATION_NAME_SEARCH_OUTPUT =
  SearchPersonOrgOutputSchema.parse({
    results: [
      {
        emplId: FINALIZATION_EID,
        name: FINALIZATION_RUN_INPUT.employeeName,
        department: "Housing/Dining/Hospitality",
        jobTitle: FINALIZATION_VARIABLES.payrollTitle,
        employeeStatus: "active",
        hrStatus: 'Active', startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "",
hdh: true,
      },
    ],
    selection: {
      status: "resolved",
      selected: {
        emplId: FINALIZATION_EID,
        name: FINALIZATION_RUN_INPUT.employeeName,
        department: "Housing/Dining/Hospitality",
        jobTitle: FINALIZATION_VARIABLES.payrollTitle,
        employeeStatus: "active",
        hrStatus: 'Active', startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "",
hdh: true,
      },
      candidateEids: [FINALIZATION_EID],
    },
  });

export const FINALIZATION_JOB_SUMMARY_READ = UcpathJobSummaryReadSchema.parse({
  state: "read",
  summary: {
    pageStateId: "ucpath.workforce-job-summary.detail-ready",
    emplId: FINALIZATION_EID,
    displayedName: FINALIZATION_NAME,
    jobRows: [
      {
        rowIndex: 0,
        emplRecord: "0",
        hrStatus: { state: "present", value: "Active" },
        businessUnit: "SDCMP",
        effectiveDate: { state: "present", value: "06/01/2026" },
        positionNumber: { state: "present", value: "40012345" },
        deptId: { state: "present", value: "000412" },
        department: { state: "present", value: "Housing/Dining/Hospitality" },
        jobCode: {
          state: "present",
          value: FINALIZATION_VARIABLES.payrollTitleCode,
        },
        jobTitle: {
          state: "present",
          value: FINALIZATION_VARIABLES.payrollTitle,
        },
        expectedJobEndDate: {
          state: "absent",
          reason: "the fixture job has no expected end date",
        },
        fte: { state: "present", value: "0.500000" },
        emplClass: { state: "present", value: "Student" },
      },
    ],
    rowCount: 1,
    renderContext: {
      entry: "auto-detail",
      searchResultRows: 0,
      employmentInstances: "already-complete",
    },
    observedAt: FINALIZATION_NOW,
  },
});

export const FINALIZATION_IDEMPOTENCY_KEY = kualiFinalizationIdempotencyKey({
  actionId: FINALIZATION_ACTION_ID,
  documentNumber: FINALIZATION_DOCUMENT,
  emplId: FINALIZATION_EID,
  variables: FINALIZATION_VARIABLES,
});

export const FINALIZATION_SCOPE_OUTPUTS = Object.freeze({
  approval: {
    documentNumber: FINALIZATION_DOCUMENT,
    approved: {
      authority: "operator-approval",
      emplId: FINALIZATION_EID,
      chosenFrom: "checked" as const,
      evidenceDigest: "a".repeat(64),
      ucpathName: FINALIZATION_NAME,
      nameTier: "same" as const,
      approvalShape: "one-click" as const,
    },
    jobs: {
      disposition: "single-active-job" as const,
      rowCount: 1,
      activeRowCount: 1,
      inactiveRowCount: 0,
      unknownRowCount: 0,
      rows: [
        {
          rowIndex: 0,
          emplRecord: "0",
          hrStatus: "Active",
          tier: "active" as const,
          department: "Housing/Dining/Hospitality",
          jobTitle: "STDT 2",
          effectiveDate: "06/01/2026",
        },
      ],
      unreadableCells: [],
    },
  },
  [FINALIZATION_DEPARTMENT_NODE]: {
    option: FINALIZATION_DEPARTMENT_OPTION,
    departmentCode: "000412",
    optionDescription: "Housing/Dining/Hospitality",
    ucpathDepartment: "HOUSING/DINING/HOSPITALITY",
    observedOptionCount: 6,
  },
  "filing-presence": {
    kind: "ucpath-termination-filing-presence" as const,
    transactionId: FINALIZATION_TRANSACTION_NUMBER,
    emplId: FINALIZATION_EID,
    effectiveDate: FINALIZATION_VARIABLES.terminationEffectiveDate,
    approvalStatus: "Pending" as const,
    displayedName: FINALIZATION_NAME,
    observedAt: FINALIZATION_NOW,
    source: "ss-smart-hr-detail-read" as const,
    receiptDisposition: "operator-asserted" as const,
    authority: "kuali-finalization-precondition" as const,
  },
});

function admittedFinalizationInput() {
  const source = protectedSecretSource({ profileName: FINALIZATION_VARIABLES.timekeeperName });
  const signer = readProfileIdentity(source);
  const binding = ProtectedInputBindingSchema.parse({ kind: "profile", inputPath: "timekeeperName",
    name: "timekeeperName", profileId: signer.profileId, sessionEpoch: signer.sessionEpoch });
  const admitted = admitProtectedInput(separationsKualiFinalizationDescriptor, [FINALIZATION_RUN_INPUT],
    source, { sourceBindings: [binding] })[0];
  if (admitted === undefined) throw new Error("fixture protected input admission missing");
  return admitted;
}

export function finalizationQueuedRun(
  options: Readonly<{ dryRun?: boolean; startAt?: string }> = {},
): Record<string, unknown> {
  const admitted = admittedFinalizationInput();
  return {
    envelope: {
      runId: FINALIZATION_RUN_ID,
      workflow: FINALIZATION_WORKFLOW_ID,
      itemId: FINALIZATION_ITEM_ID,
      traceId: "sf-100000-2222",
      descriptorVersion: 1,
      contractFingerprint:
        separationsKualiFinalizationDescriptor.contractFingerprint,
      buildId: currentBuildId(),
      resolvedInstance: { kuali: "prod", ucpath: "prod" },
      configFingerprint: FINALIZATION_CONFIG_FINGERPRINT,
      configSnapshotId: CONFIG_SNAPSHOT.configSnapshotId,
      shape: "single",
      priority: "bulk",
      dryRun: options.dryRun ?? false,
      ...(options.startAt === undefined ? {} : { startAt: options.startAt }),
      attempt: 1,
      enqueuedAt: FINALIZATION_NOW,
    },
    input: {
      raw: admitted.raw,
      parsed: {
        schemaHash: deriveSchemaHash(
          SeparationsKualiFinalizationCanonicalInput,
          "output",
        ),
        value: admitted.admitted,
        protectedBindings: admitted.bindings,
      },
      ingressSchemaHash: deriveSchemaHash(
        SeparationsKualiFinalizationInput,
        "input",
      ),
    },
    lifecycle: { state: "queued" },
    claimGeneration: 0,
    version: 1,
    createdAt: FINALIZATION_NOW,
    updatedAt: FINALIZATION_NOW,
  };
}
