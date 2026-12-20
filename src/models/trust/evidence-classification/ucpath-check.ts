import { deepFreeze } from "../../../rules/validation/immutability.js";
import { ucpathReadEvidence, open, person, population, identifierDigest, taskOutput, workflowInput, workflowResult } from "./support/row-builders.js";
import type { EvidenceValueScope } from "../evidence-classification.js";

export const check: readonly unknown[] = deepFreeze(ucpathReadEvidence.check);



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
