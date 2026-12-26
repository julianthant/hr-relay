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
function draft(scope: EvidenceValueScope, p: string) {
  return [...privateHr(scope, p + "draftId"), ...person(scope, p + "displayedName"), ...selection(scope, p + "selection.")];
}
function redistribution(scope: EvidenceValueScope, p: string) {
  return [...population(scope, p + "groups"), ...proof(scope, p + "draft.", "draft")];
}
function validation(scope: EvidenceValueScope, p: string) {
  return [...open(scope, p + "reasonCode", p + "submitEnabled"), ...privateHr(scope, p + "messages", p + "comments"),
    ...population(scope, p + "choices"), ...proof(scope, p + "run.", "run")];
}
function submission(scope: EvidenceValueScope, p: string) {
  return [...open(scope, p + "approval"), ...privateHr(scope, p + "transactionId"), ...proof(scope, p + "validation.", "validate")];
}
const phases = { draft, run: redistribution, validate: validation, submit: submission };
function proof(scope: EvidenceValueScope, p: string, phase?: keyof typeof phases): unknown[] {
  const status = phase === "validate" || phase === "run" ? [] : open(scope, p + "status");
  const describe = phase === undefined ? Object.values(phases) : [phases[phase]];
  return [...open(scope, p + "phase", p + "observedAt"), ...status, ...describe.flatMap(fields => fields(scope, p))];
}
const commits = [
  ["ucpath/save-sct-draft", "draft"], ["ucpath/create-sct-redistribution", "run"],
  ["ucpath/save-sct-validation", "validate"], ["ucpath/submit-sct", "submit"],
] as const;
const salaryCostTransferRows = [
  ...["salary-cost-transfer", "salary-cost-transfer-transfer"].flatMap(id => [
    ...request(workflowInput(id), ""), ...selection(workflowResult(id), "selection."),
    ...open(workflowResult(id), "state", "approval"), ...privateHr(workflowResult(id), "transactionId"),
  ]),
  ...payroll(taskOutput("ucpath/read-sct-payroll"), ""), ...selection(taskOutput("workflow:salary-cost-transfer/read-selection"), ""),
  ...open(taskOutput("ucpath/stage-sct-phase"), "stagedPageState", "phase"), ...identifierDigest(taskOutput("ucpath/stage-sct-phase"), "targetDigest"),
  ...commits.flatMap(([id, phase]) => [
    ...proof(taskOutput(id), "receipt.", phase), ...proof(writeProof(id), "", phase),
  ]),
  ...["match", "verify"].flatMap(verb => {
    const scope = taskOutput("ucpath/" + verb + "-sct-phase");
    return [...proof(scope, "proof."), ...open(scope, "state", "observedAt", "matches", "evidence.source", "evidence.sourceState", "evidence.observedAt"),
      ...privateHr(scope, "reason"), ...population(scope, "evidence"), ...identifierDigest(scope, "queryDigest", "evidence.idempotencyKeyDigest", "evidence.queryDigest", "evidence.evidenceRef")];
  }),
];

const lookupIds = ["ucpath-transaction-lookup", "ucpath-transaction-lookup-search"];

export const check: readonly unknown[] = deepFreeze([
  ...ucpathReadEvidence.check,
  ...salaryCostTransferRows,
  ...lookupIds.map(workflowInput).flatMap(scope => [
    ...person(scope, "emplId", "transactionNumber"),
    ...open(scope, "source", "status", "from", "through"),
    ...privateHr(scope, "action"),
  ]),
  ...[taskOutput("ucpath/search-transactions"), ...lookupIds.map(workflowResult)].flatMap(scope => [
    ...person(scope, "emplId", "rows.transactionId"),
    ...open(scope, "source", "observedAt", "state", "reason", "checkInUcpath", "scannedRowCount",
      "appliedFilters", "excludedByFilter", "rows.approvalStatus", "rows.startDate", "rows.submittedAt"),
    ...privateHr(scope, "rows.action"),
    ...population(scope, "rows"),
  ]),
]);

function row(scope: EvidenceValueScope, prefix = "") {
  return [
    ...identifierDigest(scope, ...["sourceDigest", "workbookId", "sheetId", "rowId", "sheet", "livedName", "legalName", "transactionNumber"].map(field => `${prefix}${field}`)),
    ...open(scope, ...["workbookVersion", "sourceOrder", "conflictRows"].map(field => `${prefix}${field}`)),
  ];
}
function result(scope: EvidenceValueScope) {
  return [...row(scope, "row."), ...open(scope, "state", "nameMatch", "matchedAgainst", "approvalStatus", "effectiveDate"),
    ...person(scope, "emplId"), ...identifierDigest(scope, "ucpathName")];
}
export const processEidEvidence = deepFreeze([
  ...["process-eid-results", "process-eid-publication"].flatMap(id => [
    ...identifierDigest(workflowInput(id), "name", "table.name", "table.columns"), ...population(workflowInput(id), "table.rows"),
    ...open(workflowInput(id), "table.rowSubject"), ...open(workflowResult(id), "state", "version", "receiptState"),
    ...identifierDigest(workflowResult(id), "operationId", "libraryId", "message"),
  ]),
  ...["process-eid", "process-eid-roster"].flatMap(id => [
    ...open(workflowInput(id), "source", "roster.hasRows"), ...population(workflowInput(id), "roster.rows", "roster.skipped"),
    ...population(workflowResult(id), "roster.rows", "roster.skipped", "members"),
    ...open(workflowResult(id), "roster.hasRows", "workbook.state", "workbook.version", "workbook.receiptState"),
    ...identifierDigest(workflowResult(id), "workbook.operationId", "workbook.libraryId"),
  ]),
  ...["process-eid-row", "process-eid-lookup"].flatMap(id => [...row(workflowInput(id)), ...result(workflowResult(id))]),
  ...population(taskOutput("workflow:process-eid/read-roster"), "rows", "skipped"),
  ...open(taskOutput("workflow:process-eid/read-roster"), "hasRows"),
  ...row(taskOutput("workflow:process-eid-row/verify-row")),
  ...result(taskOutput("workflow:process-eid-row/match-employee")),
  ...open(taskOutput("ucpath/read-transaction-employee"), "state", "approvalStatus", "effectiveDate"),
  ...person(taskOutput("ucpath/read-transaction-employee"), "emplId"),
  ...identifierDigest(taskOutput("ucpath/read-transaction-employee"), "transactionNumber", "ucpathName"),
]);
