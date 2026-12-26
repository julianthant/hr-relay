import { deepFreeze } from "../../../rules/validation/immutability.js";
import { gateResult, identifierDigest, open, person, population, privateHr, taskOutput, workflowInput, workflowResult, writeProof } from "./support/row-builders.js";
import type { EvidenceValueScope } from "../evidence-classification.js";

import { approvedOcrRecordLeaves, approvedOcrReferenceLeaves } from "./support/approved-ocr-leaves.js";

const PAYPATH_POSITION_FIELDS = ["effectiveDate", "positionChangeReason", "positionPool", "positionNumber"] as const;
function payPathReadLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...person(scope, `${prefix}emplId`, `${prefix}displayedName`),
    ...open(scope, `${prefix}pageStateId`, `${prefix}observedAt`, ...PAYPATH_POSITION_FIELDS.map(field => `${prefix}position.${field}`))];
}
function workStudyPlanLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...person(scope, `${prefix}emplId`, `${prefix}name`),
    ...privateHr(scope, `${prefix}effectiveDate`, `${prefix}comments`),
    ...open(scope, ...["positionChangeReason", "positionPool"].map(field => `${prefix}${field}`),
      ...PAYPATH_POSITION_FIELDS.map(field => `${prefix}current.${field}`))];
}
function workStudyProofLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...person(scope, `${prefix}emplId`, `${prefix}displayedName`),
    ...privateHr(scope, `${prefix}effectiveDate`),
    ...open(scope, ...["kind", "transactionId", "action", "approvalStatus", "source"].map(field => `${prefix}${field}`))];
}
const stage = taskOutput("ucpath/stage-paypath-work-study");

const workStudyRows: readonly unknown[] = deepFreeze([
  ...person(taskOutput("ucpath/read-work-study-assignment"), "emplId", "expectedName"),
  ...privateHr(taskOutput("ucpath/read-work-study-assignment"), "emplRecord", "positionNumber", "requestedDate", "hireDate"),
  ...open(taskOutput("ucpath/read-work-study-assignment"), "observedAt", "correction", "source"),
  { scope: taskOutput("ucpath/read-work-study-assignment"), path: "alertText", classification: "direct-identifier", transform: "drop" },
  ...privateHr(taskOutput("new-kronos/read-work-study-clock-in"), "rangeStart", "rangeEnd", "punchDate"),
  ...["work-study", "work-study-transaction"].flatMap(id => {
    const scope = gateResult(id, "review-work-study-date");
    return [...open(scope, "decision"), ...identifierDigest(scope, "evidenceDigest")];
  }),
  ...payPathReadLeaves(taskOutput("ucpath/read-paypath-position"), ""),
  ...person(stage, "staged.emplId", "staged.displayedName"),
  ...open(stage, "stagedPageState", "staged.pageStateId", "staged.observedAt", "staged.values.positionChangeReason", "staged.values.positionPool"),
  ...privateHr(stage, "staged.values.effectiveDate", "staged.values.jobDataComments", "staged.values.initiatorComments"),
  ...["stage", "submit"].map(verb => ({ scope: taskOutput(`ucpath/${verb}-paypath-work-study`), path: "alertText", classification: "direct-identifier", transform: "drop" })),
  ...workStudyProofLeaves(taskOutput("ucpath/submit-paypath-work-study"), "receipt."),
  ...workStudyProofLeaves(writeProof("ucpath/submit-paypath-work-study"), ""),
  ...["match", "verify"].flatMap(verb => {
    const scope = taskOutput(`ucpath/${verb}-paypath-work-study`);
    return [...open(scope, "state", "reason", "matches", "observedAt", "evidence.source", "evidence.sourceState", "evidence.observedAt"),
      ...identifierDigest(scope, "queryDigest", "evidence.idempotencyKeyDigest", "evidence.queryDigest", "evidence.evidenceRef"),
      ...population(scope, "evidence"), ...workStudyProofLeaves(scope, "proof.")];
  }),
  { scope: taskOutput("ucpath/read-paypath-position"), path: "alertText", classification: "direct-identifier", transform: "drop" },
  ...["work-study-ucpath-auth", "work-study-reference-check"].flatMap(id => payPathReadLeaves(workflowResult(id), "")),
  ...workStudyPlanLeaves(taskOutput("workflow:work-study/read-transaction-plan"), ""),
  ...["work-study", "work-study-transaction"].flatMap(id => [
    ...workStudyPlanLeaves(workflowResult(id), "plan."), ...open(workflowResult(id), "state"), ...workStudyProofLeaves(workflowResult(id), "receipt."),
  ]),
  ...["work-study", "work-study-ucpath-auth", "work-study-transaction", "work-study-reference-check"]
    .flatMap(id => [...person(workflowInput(id), "emplId"), ...open(workflowInput(id), "effectiveDate")]),
]);

function target(scope: EvidenceValueScope, prefix = ""): unknown[] {
  return [...identifierDigest(scope, `${prefix}emplId`, `${prefix}expectedName`), ...privateHr(scope, `${prefix}signatureDate`)];
}
function profile(scope: EvidenceValueScope, prefix: string, dateField: "dates" | "date"): unknown[] {
  return [...identifierDigest(scope, `${prefix}emplId`, `${prefix}displayedName`), ...privateHr(scope, prefix + dateField),
    ...open(scope, ...["pageStateId", "observation", "explicitEmpty", "observedAt"].map(field => `${prefix}${field}`))];
}
function proof(scope: EvidenceValueScope, prefix = ""): unknown[] {
  return [...identifierDigest(scope, `${prefix}emplId`), ...privateHr(scope, `${prefix}signatureDate`),
    ...open(scope, `${prefix}kind`, `${prefix}source`), ...profile(scope, `${prefix}profile.`, "date"), ...open(scope, `${prefix}profile.dateCount`)];
}
function plan(scope: EvidenceValueScope): unknown[] {
  return [...open(scope, "state", "reason"), ...identifierDigest(scope, "emplId"), ...target(scope, "target.")];
}
const crm = taskOutput("crm/read-oath-witness");
const workflows = ["oath-signature", "oath-signature-crm-witness", "oath-signature-employment", "oath-signature-signature-save"];

const oathSignatureRows: readonly unknown[] = deepFreeze([
  ...open(crm, "state"), ...identifierDigest(crm, "emplId", "displayedName"),
  ...privateHr(crm, "employmentDate", "signatureDate", "signatureTime", "recordId"),
  ...plan(taskOutput("workflow:oath-signature/read-signature-plan")),
  ...target(taskOutput("workflow:oath-signature/read-employment")),
  ...open(taskOutput("workflow:oath-signature/read-skipped-signature"), "disposition", "reason"),
  ...identifierDigest(taskOutput("workflow:oath-signature/read-skipped-signature"), "emplId"),
  ...["read-oath-profile", "stage-oath-signature"].flatMap(id => profile(taskOutput(`ucpath/${id}`), "profile.", "dates")),
  ...open(taskOutput("ucpath/stage-oath-signature"), "stagedPageState"),
  ...["match-oath-signature", "verify-oath-signature"].flatMap(id => {
    const scope = taskOutput(`ucpath/${id}`);
    return [...open(scope, "state", "reason", "observedAt", "evidence.source", "evidence.sourceState", "evidence.observedAt"),
      ...identifierDigest(scope, "evidence.idempotencyKeyDigest", "evidence.queryDigest", "evidence.evidenceRef"),
      ...population(scope, "evidence"), ...proof(scope, "proof.")];
  }),
  ...proof(taskOutput("ucpath/save-oath-signature"), "proof."), ...proof(writeProof("ucpath/save-oath-signature")),
  ...workflows.flatMap(id => [...target(workflowInput(id)), ...open(workflowInput(id), "source.kind"),
    ...approvedOcrRecordLeaves(workflowInput(id), "record."), ...approvedOcrReferenceLeaves(workflowInput(id), "approval.")]),
  ...["oath-signature-crm-witness", "oath-signature-employment"].flatMap(id => plan(workflowResult(id))),
  ...["oath-signature", "oath-signature-signature-save"].flatMap(id => [...open(workflowResult(id), "disposition", "reason", "step"),
    ...identifierDigest(workflowResult(id), "emplId"), ...privateHr(workflowResult(id), "signatureDate"), ...proof(workflowResult(id), "proof.")]),
]);

export const ucpathWriteWorkflowRows: readonly unknown[] = deepFreeze([...workStudyRows, ...oathSignatureRows]);
