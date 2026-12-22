import { deepFreeze } from "../../../rules/validation/immutability.js";
import { open, person, population, privateHr, taskOutput, ucpathReadEvidence, workflowInput, workflowResult } from "./support/row-builders.js";

const lookupIds = ["ucpath-transaction-lookup", "ucpath-transaction-lookup-search"];

export const check: readonly unknown[] = deepFreeze([
  ...ucpathReadEvidence.check,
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
