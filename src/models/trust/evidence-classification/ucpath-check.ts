import { deepFreeze } from "../../../rules/validation/immutability.js";
import { identifierDigest, open, person, population, privateHr, taskOutput, workflowInput, workflowResult, writeProof, ucpathReadEvidence } from "./support/row-builders.js";
import type { EvidenceValueScope } from "../evidence-classification.js";

function request(scope: EvidenceValueScope, prefix: string) {
  return [...person(scope, prefix + "emplId"), ...privateHr(scope, prefix + "positionNumber", prefix + "effectiveDate")];
}
function payroll(scope: EvidenceValueScope, p: string) {
  return [...request(scope, p + "request."), ...privateHr(scope, p + "fromDate", p + "thruDate", p + "emplRecord"),
    ...population(scope, p + "rows"), ...open(scope, p + "mode", p + "pagination", p + "observedAt")];
}
function selection(scope: EvidenceValueScope, p: string) {
  return [...request(scope, p + "request."), ...payroll(scope, p + "payroll."), ...person(scope, p + "expectedName"),
    ...population(scope, p + "selectedRows"), ...identifierDigest(scope, p + "selectionDigest")];
}
function proof(scope: EvidenceValueScope, p: string) {
  return [...open(scope, p + "phase", p + "observedAt", p + "status", p + "approval", p + "reasonCode", p + "submitEnabled"),
    ...privateHr(scope, p + "transactionId", p + "draftId", p + "messages", p + "comments"), ...person(scope, p + "displayedName"),
    ...population(scope, p + "choices", p + "groups"), ...selection(scope, p + "selection."),
    ...["draft.", "run.draft.", "validation.run.draft."].flatMap(path => [
      ...open(scope, p + path + "phase", p + path + "status", p + path + "observedAt"),
      ...privateHr(scope, p + path + "draftId"), ...person(scope, p + path + "displayedName"), ...selection(scope, p + path + "selection."),
    ]),
    ...["run.", "validation.run."].flatMap(path => [...open(scope, p + path + "phase", p + path + "observedAt"), ...population(scope, p + path + "groups")]),
    ...open(scope, p + "validation.phase", p + "validation.reasonCode", p + "validation.submitEnabled", p + "validation.observedAt"),
    ...privateHr(scope, p + "validation.messages", p + "validation.comments"), ...population(scope, p + "validation.choices")];
}
const salaryCostTransferRows = [
  ...["salary-cost-transfer", "salary-cost-transfer-transfer"].flatMap(id => [
    ...request(workflowInput(id), ""), ...selection(workflowResult(id), "selection."),
    ...open(workflowResult(id), "state", "approval"), ...privateHr(workflowResult(id), "transactionId"),
  ]),
  ...payroll(taskOutput("ucpath/read-sct-payroll"), ""), ...selection(taskOutput("workflow:salary-cost-transfer/read-selection"), ""),
  ...open(taskOutput("ucpath/stage-sct-phase"), "stagedPageState", "phase"), ...identifierDigest(taskOutput("ucpath/stage-sct-phase"), "targetDigest"),
  ...["ucpath/save-sct-draft", "ucpath/create-sct-redistribution", "ucpath/save-sct-validation", "ucpath/submit-sct"].flatMap(id => [
    ...proof(taskOutput(id), "receipt."), ...proof(writeProof(id), ""),
  ]),
  ...["match", "verify"].flatMap(verb => {
    const scope = taskOutput("ucpath/" + verb + "-sct-phase");
    return [...proof(scope, "proof."), ...open(scope, "state", "observedAt", "matches", "evidence.source", "evidence.sourceState", "evidence.observedAt"),
      ...privateHr(scope, "reason"), ...population(scope, "evidence"), ...identifierDigest(scope, "queryDigest", "evidence.idempotencyKeyDigest", "evidence.queryDigest", "evidence.evidenceRef")];
  }),
];

export const check: readonly unknown[] = deepFreeze([...ucpathReadEvidence.check, ...salaryCostTransferRows]);
