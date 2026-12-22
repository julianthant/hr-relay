import { deepFreeze } from "../../../rules/validation/immutability.js";
import { open, person, population, privateHr, taskOutput, ucpathReadEvidence, workflowInput, workflowResult } from "./support/row-builders.js";

const lookupInput = workflowInput("ucpath-transaction-lookup");

export const check: readonly unknown[] = deepFreeze([
  ...ucpathReadEvidence.check,
  ...person(lookupInput, "emplId", "transactionNumber"),
  ...open(lookupInput, "source", "status", "from", "through"),
  ...privateHr(lookupInput, "action"),
  ...[taskOutput("ucpath/search-transactions"), workflowResult("ucpath-transaction-lookup")].flatMap(scope => [
    ...person(scope, "emplId", "rows.transactionId"),
    ...open(scope, "source", "observedAt", "state", "reason", "checkInUcpath", "scannedRowCount",
      "appliedFilters", "excludedByFilter", "rows.approvalStatus", "rows.startDate", "rows.submittedAt"),
    ...privateHr(scope, "rows.action"),
    ...population(scope, "rows"),
  ]),
]);
