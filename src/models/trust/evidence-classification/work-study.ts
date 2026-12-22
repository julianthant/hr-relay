import { deepFreeze } from "../../../rules/validation/immutability.js";
import { identifierDigest, open, person, population, privateHr, taskOutput, workflowInput, workflowResult, writeProof } from "./support/row-builders.js";
import type { EvidenceValueScope } from "../evidence-classification.js";

const PAYPATH_POSITION_FIELDS = ["effectiveDate", "positionChangeReason", "positionPool", "positionNumber"] as const;
function payPathReadLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...person(scope, `${prefix}emplId`, `${prefix}displayedName`),
    ...open(scope, `${prefix}pageStateId`, `${prefix}observedAt`, ...PAYPATH_POSITION_FIELDS.map(field => `${prefix}position.${field}`))];
}
function workStudyPlanLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...person(scope, `${prefix}emplId`, `${prefix}name`),
    ...open(scope, ...["effectiveDate", "positionChangeReason", "positionPool", "comments"].map(field => `${prefix}${field}`),
      ...PAYPATH_POSITION_FIELDS.map(field => `${prefix}current.${field}`))];
}
function workStudyProofLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...person(scope, `${prefix}emplId`, `${prefix}displayedName`),
    ...open(scope, ...["kind", "effectiveDate", "transactionId", "action", "approvalStatus", "source"].map(field => `${prefix}${field}`))];
}
const WORK_STUDY_STAGED_FIELDS = ["effectiveDate", "positionChangeReason", "positionPool", "jobDataComments", "initiatorComments"] as const;


function compensationTargetLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...person(scope, `${prefix}emplId`, `${prefix}expectedName`),
    ...privateHr(scope, ...["emplRecord", "positionNumber", "oldRate", "newRate", "comments"].map(key => prefix + key)),
    ...open(scope, ...["effectiveDate", "action", "actionReason"].map(key => prefix + key))];
}
function compensationProofLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...compensationTargetLeaves(scope, prefix), ...open(scope, ...["kind", "workflowStatus", "requestStatus", "source"].map(key => prefix + key)),
    ...privateHr(scope, `${prefix}transactionId`)];
}
function compensationOutcomeLeaves(scope: EvidenceValueScope): unknown[] {
  return [...compensationTargetLeaves(scope, "target."), ...compensationProofLeaves(scope, "receipt."),
    ...open(scope, "state", "reason", "effectiveDate", "throughDate", "lastDateWorked", "lastClockInDate")];
}
const compensationEligibilityLeaves = (scope: EvidenceValueScope) => [
  ...person(scope, "emplId", "expectedName"), ...privateHr(scope, "emplRecord", "positionNumber"),
  ...open(scope, "state", "reason", "jobCode", "stdt3StartDate", "effectiveDate", "throughDate"),
];

export const workStudyRows: readonly unknown[] = deepFreeze([
  ...compensationEligibilityLeaves(taskOutput("ucpath/read-compensation-eligibility")),
  ...["comp-update", "comp-update-eligibility", "comp-update-work-history", "comp-update-transaction"].flatMap(id => person(workflowInput(id), "emplId")),
  ...compensationEligibilityLeaves(workflowResult("comp-update-eligibility")),
  ...[taskOutput("workflow:comp-update/read-transaction-plan"), workflowResult("comp-update-work-history")].flatMap(scope => [
    ...compensationTargetLeaves(scope, "target."),
    ...open(scope, "state", "reason", "lastDateWorked", "lastClockInDate", "effectiveDate", "throughDate"),
  ]),
  ...[taskOutput("workflow:comp-update/read-outcome"), workflowResult("comp-update"), workflowResult("comp-update-transaction")].flatMap(compensationOutcomeLeaves),
  ...person(taskOutput("new-kronos/read-compensation-work-history"), "emplId", "expectedName"),
  ...open(taskOutput("new-kronos/read-compensation-work-history"), "rangeStart", "rangeEnd", "lastDateWorked", "lastClockInDate", "complete", "observedAt"),
  ...compensationTargetLeaves(taskOutput("ucpath/stage-compensation"), "staged.target."),
  ...person(taskOutput("ucpath/stage-compensation"), "staged.displayedName"),
  ...open(taskOutput("ucpath/stage-compensation"), "stagedPageState", "staged.pageStateId", "staged.observedAt"),
  ...compensationProofLeaves(taskOutput("ucpath/submit-compensation"), "receipt."),
  ...compensationProofLeaves(writeProof("ucpath/submit-compensation"), ""),
  ...["match", "verify"].flatMap(verb => {
    const scope = taskOutput(`ucpath/${verb}-compensation`);
    return [...compensationProofLeaves(scope, "proof."), ...open(scope, "state", "reason", "matches", "observedAt", "evidence.source", "evidence.sourceState", "evidence.observedAt"),
      ...identifierDigest(scope, "queryDigest", "evidence.idempotencyKeyDigest", "evidence.queryDigest", "evidence.evidenceRef"), ...population(scope, "evidence")];
  }),

  ...payPathReadLeaves(taskOutput("ucpath/read-paypath-position"), ""),
  ...person(taskOutput("ucpath/stage-paypath-work-study"), "staged.emplId", "staged.displayedName"),
  ...open(taskOutput("ucpath/stage-paypath-work-study"), "stagedPageState", "staged.pageStateId", "staged.observedAt",
    ...WORK_STUDY_STAGED_FIELDS.map(field => `staged.values.${field}`)),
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
  ...["work-study", "work-study-ucpath-auth", "work-study-transaction", "work-study-reference-check"].flatMap(id => [...person(workflowInput(id), "emplId"), ...open(workflowInput(id), "effectiveDate")]),
]);
