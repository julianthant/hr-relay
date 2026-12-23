import { deepFreeze } from "../../../rules/validation/immutability.js";
import { gateResult, identifierDigest, open, population, taskOutput, workflowInput, workflowResult, writeProof } from "./support/row-builders.js";
import type { EvidenceValueScope } from "../evidence-classification.js";

function i9CreationProofLeaves(scope: EvidenceValueScope, prefix: string, remote: boolean): unknown[] {
  return [...open(scope, `${prefix}kind`, `${prefix}source`),
    ...identifierDigest(scope, ...(remote ? ["profileId", "i9Id", "startDate", "email"]
      : ["profileId", "firstName", "lastName", "dob", "email", "departmentNumber"]).map(path => `${prefix}${path}`))];
}

function hireProofLeaves(scope: EvidenceValueScope, prefix = ""): unknown[] {
  return [...open(scope, ...["kind", "source", "action", "approvalStatus", "detailVerified"].map(path => `${prefix}${path}`)),
    ...identifierDigest(scope, ...["transactionId", "profileId", "displayedName", "emplId", "effectiveDate", "positionNumber", "email", "dob"].map(path => `${prefix}${path}`))];
}

function onboardingRosterLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [
    ...identifierDigest(scope, `${prefix}workbookId`, `${prefix}sheetId`, `${prefix}rowId`, `${prefix}rowKey.email`),
    ...open(scope, `${prefix}workbookType`, `${prefix}referenceDigest`, `${prefix}workbookVersion`, `${prefix}capturedAt`),
  ];
}

function onboardingPlanLeaves(scope: EvidenceValueScope, prefix = ""): unknown[] {
  return [
    ...identifierDigest(scope, `${prefix}recordId`, `${prefix}postalCodeOverride`,
      ...["firstName", "lastName", "middleName", "preferredFirstName", "preferredLastName", "preferredMiddleName",
        "ssn", "dob", "address", "addressLine2", "city", "state", "postalCode", "phone", "email", "positionNumber",
        "departmentNumber", "recruitmentNumber", "employeeClassification", "hourlyRateMinor", "effectiveDate",
        "expectedJobEndDate"].map(path => `${prefix}employee.${path}`)),
    ...onboardingRosterLeaves(scope, `${prefix}roster.`),
    ...open(scope, `${prefix}jobEndDateSource`, `${prefix}ssnState`),
  ];
}

function onboardingSubjectLeaves(scope: EvidenceValueScope, prefix = ""): unknown[] {
  return [
    ...open(scope, `${prefix}state`, `${prefix}matchedBy`),
    ...identifierDigest(scope, `${prefix}person.emplId`, `${prefix}person.name`),
    ...population(scope, `${prefix}candidateEids`, `${prefix}candidates`),
  ];
}

function onboardingLookupLeaves(scope: EvidenceValueScope): unknown[] {
  return [
    ...open(scope, "state", "subjectState", "childRunId", "result.i9Status"),
    ...identifierDigest(scope, "result.signerName", "result.profileId", "result.i9Id"),
  ];
}

function onboardingProfileLeaves(scope: EvidenceValueScope, prefix = ""): unknown[] {
  return [
    ...open(scope, ...["state", "subjectState", "i9Status", "reason"].map(path => `${prefix}${path}`)),
    ...identifierDigest(scope, `${prefix}profileId`,
      ...["firstName", "lastName", "middleName", "ssn", "dob", "email", "departmentNumber", "startDate"].map(path => `${prefix}request.${path}`)),
  ];
}

export const onboardingRows: readonly unknown[] = deepFreeze([
  ...["onboarding", "onboarding-crm-data", "onboarding-ucpath-search", "onboarding-i9-search", "onboarding-hire-writes", "onboarding-reference-check"].flatMap(id => [
    ...open(workflowInput(id), "mode", "configuredJobEndDate", "roster.state", "roster.reason"),
    ...identifierDigest(workflowInput(id), "email", "postalCodeOverride", "roster.row.references.legalName", "roster.row.references.livedName"),
    ...onboardingRosterLeaves(workflowInput(id), "roster.binding."),
    ...onboardingRosterLeaves(workflowInput(id), "roster.row.binding."),
    ...open(gateResult(id, "roster-choice"), "decision"),
    ...onboardingRosterLeaves(gateResult(id, "roster-choice"), "row.binding."),
    ...identifierDigest(gateResult(id, "roster-choice"), "row.references.legalName", "row.references.livedName"),
  ]),
  ...[taskOutput("workflow:onboarding/read-hire-plan"), workflowResult("onboarding-crm-data")].flatMap(scope => onboardingPlanLeaves(scope)),
  ...[taskOutput("workflow:onboarding/match-hire-subject"), workflowResult("onboarding-ucpath-search"), workflowResult("onboarding-reference-check")].flatMap(scope => onboardingSubjectLeaves(scope)),
  ...[taskOutput("workflow:onboarding/read-i9-lookup"), workflowResult("onboarding-i9-search")].flatMap(scope => onboardingLookupLeaves(scope)),
  ...open(taskOutput("workflow:onboarding/read-other-hires"), "review", "transactions.approvalStatus"),
  ...identifierDigest(taskOutput("workflow:onboarding/read-other-hires"), "transactions.transactionId", "transactions.effectiveDate", "transactions.positionNumber"),
  ...onboardingProfileLeaves(taskOutput("workflow:onboarding/read-i9-profile-plan")),
  ...onboardingRosterLeaves(taskOutput("workflow:onboarding/read-write-plan"), "roster."),
  ...onboardingSubjectLeaves(taskOutput("workflow:onboarding/read-write-plan"), "subject."),
  ...open(taskOutput("workflow:onboarding/read-write-plan"), "hire.mode"),
  ...identifierDigest(taskOutput("workflow:onboarding/read-write-plan"), "hire.expectedName", "hire.emplId", "hire.reviewedTransactionIds", "comments", "i9",
    ...["firstName", "lastName", "middleName", "preferredFirstName", "preferredLastName", "preferredMiddleName", "ssn", "dob", "address", "addressLine2", "city", "state", "postalCode", "phone", "email", "positionNumber", "departmentNumber", "recruitmentNumber", "employeeClassification", "hourlyRateMinor", "effectiveDate", "expectedJobEndDate"].map(path => `hire.employee.${path}`),
    ...["firstName", "lastName", "middleName", "ssn", "dob", "email", "departmentNumber", "expectedName"].map(path => `i9.${path}`)),
  ...["onboarding-reference-check"].flatMap(id => [
    ...open(gateResult(id, "hire-review"), "decision", "confirmedBy"),
    ...identifierDigest(gateResult(id, "hire-review"), "emplId", "ruledOut", "transactionIds"),
  ]),
  ...["onboarding", "onboarding-hire-writes"].flatMap(id => [
    ...open(gateResult(id, "hire-review"), "decision", "confirmedBy"),
    ...identifierDigest(gateResult(id, "hire-review"), "emplId", "ruledOut", "transactionIds"),
    ...onboardingPlanLeaves(workflowResult(id), "plan."),
    ...onboardingSubjectLeaves(workflowResult(id), "subject."),
    ...open(workflowResult(id), "state", "subject.step", "i9.state", "i9.step", "hireWrite.state", "hireWrite.step", "hireWrite.disposition",
      "rosterAccess.state", "rosterAccess.step", "rosterAccess.version", "rosterAccess.receiptState", "rosterAccess.code", "rosterAccess.message"),
    ...i9CreationProofLeaves(workflowResult(id), "i9.", true),
    ...hireProofLeaves(workflowResult(id), "hireWrite.receipt."),
    ...identifierDigest(workflowResult(id), "rosterAccess.operationId", "rosterAccess.libraryId", "rosterAccess.rows"),
  ]),
  ...[false, true].flatMap(remote => {
    const suffix = remote ? "remote-record" : "profile";
    return [
      ...i9CreationProofLeaves(writeProof(`i9/create-${suffix}`), "", remote),
      ...i9CreationProofLeaves(taskOutput(`i9/create-${suffix}`), "receipt.", remote),
      ...open(taskOutput(`i9/stage-${suffix}`), "stagedPageState"),
      ...identifierDigest(taskOutput(`i9/stage-${suffix}`), "observedName"),
      ...["match", "verify"].flatMap(verb => {
        const scope = taskOutput(`i9/${verb}-${suffix}`);
        return [...open(scope, "state", "reason", "matches", "observedAt", "evidence.source", "evidence.sourceState", "evidence.observedAt"),
          ...identifierDigest(scope, "queryDigest", "evidence.idempotencyKeyDigest", "evidence.queryDigest", "evidence.evidenceRef"),
          ...population(scope, "evidence"), ...i9CreationProofLeaves(scope, "proof.", remote)];
      }),
    ];
  }),
  ...hireProofLeaves(taskOutput("ucpath/read-hire-receipt")),
  ...hireProofLeaves(writeProof("ucpath/create-hire")),
  ...hireProofLeaves(taskOutput("ucpath/create-hire"), "receipt."),
  ...open(taskOutput("ucpath/read-hire-findings"), "state", "observedAt", "source"),
  ...population(taskOutput("ucpath/read-hire-findings"), "rows"),
  ...identifierDigest(taskOutput("ucpath/read-hire-findings"), "queryDigest"),
  ...open(taskOutput("ucpath/stage-hire"), "stagedPageState", "template", "reason", "transactionIdDisplay"),
  ...identifierDigest(taskOutput("ucpath/stage-hire"), "observedName"),
  ...["match", "verify"].flatMap(verb => {
    const scope = taskOutput(`ucpath/${verb}-hire`);
    return [...open(scope, "state", "reason", "matches", "observedAt", "evidence.source", "evidence.sourceState", "evidence.observedAt"),
      ...identifierDigest(scope, "queryDigest", "evidence.idempotencyKeyDigest", "evidence.queryDigest", "evidence.evidenceRef"),
      ...population(scope, "evidence"), ...hireProofLeaves(scope, "proof.")];
  }),
  ...[
    "recordId", "recordUrl", "requestedEmail", "personalEmail", "workEmail", "recordFirstName", "recordLastName",
    "department", "recruitmentNumber", "fields.positionNumber", "fields.firstName", "fields.lastName", "fields.middleName",
    "fields.ssn", "fields.address", "fields.addressLine2", "fields.city", "fields.state", "fields.postalCode", "fields.wage",
    "fields.dob", "fields.phone", "fields.email", "fields.appointment", "fields.effectiveDate", "fields.expectedJobEndDate",
  ].map(path => ({ scope: taskOutput("crm/read-hire-data"), path, classification: "direct-identifier", transform: "digest" })),
]);
