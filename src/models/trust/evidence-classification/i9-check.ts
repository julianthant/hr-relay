import { deepFreeze } from "../../../rules/validation/immutability.js";
import { open, person, population, taskOutput, workflowInput, workflowResult } from "./support/row-builders.js";

export const i9CheckRows: readonly unknown[] = deepFreeze([
  ...open(taskOutput("workflow:i9-check/read-match-outcome"), "shouldLookup"),
  ...population(taskOutput("workflow:i9-check/read-employment-candidates"), "candidates"),
  ...person(taskOutput("workflow:i9-check/read-employment-candidates"), "candidates.emplId", "candidates.name"),
  ...open(taskOutput("workflow:i9-check/read-employment-candidates"), "candidates.hireDate"),
  ...[taskOutput("workflow:i9-check/read-match-outcome"), taskOutput("workflow:i9-check/read-retention-row"), workflowResult("i9-check"), workflowResult("i9-check-roster-match"), workflowResult("i9-check-reference-check"), workflowResult("i9-check-person-match"), workflowResult("i9-check-person-lookup")].flatMap(scope => [
    ...open(scope, "identity.status", "identity.candidateCount", "identity.reason"),
    ...person(scope, "identity.eid", "identity.name"),
    ...population(scope, "identity.candidateEids"),
  ]),
  ...[taskOutput("workflow:i9-check/read-retention-row"), workflowResult("i9-check"), workflowResult("i9-check-roster-match"), workflowResult("i9-check-reference-check")].flatMap(scope => [
    ...person(scope, "row.employeeName", "row.ppsEid", "row.ucpathEmplId", "row.reviewerName"),
    { scope, path: "row.recordId", classification: "direct-identifier", transform: "digest" },
    ...open(scope, "row.hireDate", "row.separationDate", "row.foundInUcpath", "row.action", "row.notes"),
  ]),
  ...open(workflowResult("i9-check-person-match"), "shouldLookup"),
  ...open(workflowResult("i9-check-person-lookup"), "shouldLookup"),
  ...[workflowInput("i9-check"), workflowInput("i9-check-roster-match"), workflowInput("i9-check-person-match"), workflowInput("i9-check-person-lookup"), workflowInput("i9-check-reference-check")].flatMap(scope => [
    ...person(scope, "person.name", "person.firstName", "person.lastName", "person.dob", "roster.seed.ppsEid", "reviewerName"),
    { scope, path: "person.ssn", classification: "direct-identifier", transform: "drop" },
    ...["recordId", "ocrRunId"].map(path => ({ scope, path, classification: "direct-identifier", transform: "digest" })),
    ...population(scope, "roster.rows"),
    ...open(scope, "person.hireDate", "person.sourcePages", "roster.seed.separationDate", "asOf", "person.useMatch"),
  ]),
  ...open(taskOutput("workbooks/read-result"), "state", "version", "receiptState", "code", "message"),
  { scope: taskOutput("workbooks/read-result"), path: "rows", classification: "sensitive-hr", transform: "drop" },
  ...["operationId", "libraryId"].map(path => ({ scope: taskOutput("workbooks/read-result"), path, classification: "direct-identifier", transform: "digest" })),
]);
