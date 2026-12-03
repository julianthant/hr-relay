import type { EvidenceValueScope } from "./evidence-classification.js";

type PathDeclaration = (scope: EvidenceValueScope, ...paths: readonly string[]) => readonly unknown[];
type ScopeDeclaration = (id: string) => EvidenceValueScope;

export function declareUcpathReadEvidence({
  open, person, population, workflowInput, workflowResult, taskOutput,
}: {
  open: PathDeclaration;
  person: PathDeclaration;
  population: PathDeclaration;
  workflowInput: ScopeDeclaration;
  workflowResult: ScopeDeclaration;
  taskOutput: ScopeDeclaration;
}) {
  return {
    check: [
      ...["ucpath-check", "ucpath-check-job-row"].flatMap(id => [
        ...person(workflowInput(id), "emplId"),
        ...open(workflowInput(id), "checkKind"),
        ...open(workflowResult(id), "state", "jobStatus", "terminationDate"),
      ]),
      ...open(taskOutput("workflow:ucpath-check/read-job-row"), "state", "jobStatus", "terminationDate"),
      ...["ucpath-check", "ucpath-check-transaction"].flatMap(id => [
        ...person(workflowInput(id), "transactionNumber"),
        ...open(workflowResult(id), "status", "savedDate"),
      ]),
      ...person(workflowInput("ucpath-check-transaction"), "emplId"),
      ...open(workflowInput("ucpath-check-transaction"), "checkKind"),
      ...open(workflowResult("ucpath-check-transaction"), "state"),
      ...open(taskOutput("ucpath/read-exact-transaction"), "state", "status", "savedDate"),
    ],
    search: ["ucpath/search-person-org", "ucpath/search-person-org-assignments"].map(taskOutput).flatMap(scope => [
      ...population(scope, "results", "selection.candidateEids"),
      ...person(scope, "selection.selected.emplId", "selection.selected.name", "selection.searchName"),
      ...open(scope, "selection.status", "selection.selected", "selection.selected.department",
        "selection.selected.jobTitle", "selection.selected.employeeStatus", "selection.selected.hdh", "selection.selected.hrStatus", "selection.selected.startDate", "selection.selected.effectiveDate", "selection.selected.terminationDate", "selection.selected.terminationReason"),
    ]),
  };
}
