import { personnelTasks } from "./personnel-tasks.js";
import { oathTasks } from "./oath-tasks.js";
import { defineBrowserStore } from "../../../workflow-kit/task-registry.js";
import { ucpathDriver } from "./driver-declaration.js";
import { ucpathSession } from "./session-provider.js";
import { deletePendingTerminationsTask } from "./tasks/delete-pending-terminations.js";
import { createTerminationTask } from "./tasks/create-termination.js";
import { stagePendingTerminationSweepTask } from "./tasks/stage-pending-termination-sweep.js";
import { stageTerminationTask } from "./tasks/stage-termination.js";
import { matchPendingTerminationsTask } from "./tasks/match-pending-terminations.js";
import { matchExistingTerminationTask } from "./tasks/match-existing-termination.js";
import { readJobSummaryTask } from "./tasks/read-job-summary.js";
import { searchPersonOrgAssignmentsTask, searchPersonOrgTask } from "./tasks/search-person-org.js";
import { verifyPendingTerminationsClearedTask } from "./tasks/verify-pending-terminations-cleared.js";
import { verifyTerminationTask } from "./tasks/verify-termination.js";
import { readPendingTerminationSetTask } from "./tasks/read-pending-termination-set.js";
import { readTransactionFindingsTask } from "./tasks/read-transaction-findings.js";
import { readTransactionEmployeeTask } from "./tasks/read-transaction-employee.js";
import { readExactTransactionTask } from "./tasks/read-exact-transaction.js";
import { verifyTerminationFilingPresentTask } from "./tasks/verify-termination-filing-present.js";
import { searchTransactionsTask } from "./tasks/search-transactions.js";

export const ucpathStore = defineBrowserStore(
  "ucpath",
  ucpathDriver,
  ucpathSession,
  {
    ...personnelTasks,
    ...oathTasks,
    searchPersonOrg: searchPersonOrgTask,
    searchPersonOrgAssignments: searchPersonOrgAssignmentsTask,
    readJobSummary: readJobSummaryTask,
    probeTermination: matchExistingTerminationTask,
    prepareTermination: stageTerminationTask,
    createTermination: createTerminationTask,
    verifyTermination: verifyTerminationTask,
    verifyTerminationFilingPresent: verifyTerminationFilingPresentTask,
    readPendingTerminationSet: readPendingTerminationSetTask,
    readTransactionFindings: readTransactionFindingsTask,
    readTransactionEmployee: readTransactionEmployeeTask,
    readExactTransaction: readExactTransactionTask,
    searchTransactions: searchTransactionsTask,
    probePendingTerminations: matchPendingTerminationsTask,
    preparePendingTerminationSweep: stagePendingTerminationSweepTask,
    clearPendingTerminations: deletePendingTerminationsTask,
    verifyPendingTerminationsCleared: verifyPendingTerminationsClearedTask,
  },
);
