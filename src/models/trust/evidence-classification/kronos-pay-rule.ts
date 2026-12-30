import { deepFreeze } from "../../../rules/validation/immutability.js";
import type { EvidenceValueScope } from "../evidence-classification.js";
import { identifierDigest, open, person, population, privateHr, taskOutput, workflowInput, workflowResult, writeProof } from "./support/row-builders.js";

function proposed(scope: EvidenceValueScope, prefix: string) {
  return [
    ...person(scope, `${prefix}emplId`),
    ...privateHr(scope, `${prefix}currentPayRule`, `${prefix}newPayRule`),
    ...open(scope, `${prefix}effectiveDate`),
  ];
}

function receipt(scope: EvidenceValueScope, prefix: string) {
  return [
    ...person(scope, `${prefix}emplId`), ...privateHr(scope, `${prefix}payRule`, `${prefix}presentAtReview`),
    ...open(scope, `${prefix}kind`, `${prefix}effectiveDate`, `${prefix}source`),
  ];
}

function plan(scope: EvidenceValueScope, prefix: string) {
  return [
    ...person(scope, `${prefix}emplId`, `${prefix}name`),
    ...privateHr(scope, `${prefix}unionCode`, `${prefix}currentPayRule`, `${prefix}reason`),
    ...open(scope, `${prefix}state`),
  ];
}

const skipped = taskOutput("workflow:kronos-pay-rule/read-no-change");
const planned = taskOutput("workflow:kronos-pay-rule/read-election");
const history = taskOutput("new-kronos/read-pay-rule-history");
const staged = taskOutput("new-kronos/stage-pay-rule");
const election = workflowResult("kronos-pay-rule-election");

const workflows = ["kronos-pay-rule", "kronos-pay-rule-election", "kronos-pay-rule-update"];

export function privateElectionField(workflow: string, task: string, path: string) {
  if (!workflows.includes(workflow)) return false;
  if (task === "workflow:kronos-pay-rule/read-election" && path === "reason") return false;
  if (task === "workflow:kronos-pay-rule/read-no-change" && path === "plan.reason") return false;
  return path !== "state";
}

export const payRuleRows: readonly unknown[] = deepFreeze([
  ...plan(planned, ""), ...proposed(planned, "target."),
  ...open(skipped, "state"), ...plan(skipped, "plan."),
  ...identifierDigest(history, "historyDigest"), ...privateHr(history, "existing"),
  ...receipt(history, "existing."),
  ...identifierDigest(staged, "staged.historyDigest"),
  ...proposed(staged, "staged."), ...open(staged, "stagedPageState"),
  ...receipt(taskOutput("new-kronos/save-pay-rule"), "receipt."),
  ...receipt(writeProof("new-kronos/save-pay-rule"), ""),
  ...["match", "verify"].flatMap(verb => {
    const scope = taskOutput(`new-kronos/${verb}-pay-rule`);
    return [...open(scope, "state", "reason", "matches", "observedAt", "evidence.source", "evidence.sourceState", "evidence.observedAt"),
      ...identifierDigest(scope, "queryDigest", "evidence.idempotencyKeyDigest", "evidence.queryDigest", "evidence.evidenceRef"),
      ...population(scope, "evidence"), ...receipt(scope, "proof.")];
  }),
  ...workflows.flatMap(id => person(workflowInput(id), "emplId")),
  ...plan(election, ""), ...proposed(election, "target."),
  ...["kronos-pay-rule", "kronos-pay-rule-update"].flatMap(id => {
    const scope = workflowResult(id);
    return [...open(scope, "state"), ...plan(scope, "plan."), ...proposed(scope, "plan.target."), ...receipt(scope, "receipt.")];
  }),
]);
