import { deepFreeze } from "../../../rules/validation/immutability.js";
import { gateResult, privateHr, identifierDigest, open, person, population, taskOutput, workflowInput, workflowResult, writeProof } from "./support/row-builders.js";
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

export const workStudyRows: readonly unknown[] = deepFreeze([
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
