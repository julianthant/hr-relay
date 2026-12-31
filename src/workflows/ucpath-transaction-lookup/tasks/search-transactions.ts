import { UcpathSearchTransactions } from "../../../models/systems/ucpath/search-transactions.js";
import type { UcpathTransactionLookupInput } from "../../../models/workflows/ucpath-transaction-lookup/input.js";
import { reuseTask, type WorkflowTimelineGroup } from "../../../workflow-kit/workflow-definition.js";

export function searchTransactionsCall(step: WorkflowTimelineGroup) {
  return reuseTask(step, { id: "search-transactions", contract: UcpathSearchTransactions, replay: "always-rerun" },
    (input: UcpathTransactionLookupInput) => input);
}
