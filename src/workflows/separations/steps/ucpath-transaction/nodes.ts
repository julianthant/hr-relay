import { UcpathCreateTermination } from "../../../../models/systems/ucpath/create-termination.js";
import {
  UcpathDeletePendingTerminations,
} from "../../../../models/systems/ucpath/delete-pending-terminations.js";
import {
  UcpathReadPendingTerminationSet,
} from "../../../../models/systems/ucpath/read-pending-termination-set.js";
import {
  UcpathStagePendingTerminationSweep,
} from "../../../../models/systems/ucpath/stage-pending-termination-sweep.js";
import { UcpathStageTermination } from "../../../../models/systems/ucpath/stage-termination.js";
import {
  SeparationsVerifyTerminationReceipt,
} from "../../../../models/workflows/separations/verify-termination-receipt.js";
import { defineStepEntries } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";

export const PENDING_TERMINATION_STEP = defineWorkflowStep({
  key: "pending-termination",
  label: "Pending terminations",
});

export const UCPATH_TRANSACTION_STEP = defineWorkflowStep({
  key: "ucpath-transaction",
  label: "UCPath transaction",
});

export const PENDING_SET_NODE = "pending-set";
export const SWEEP_NODE = "clear-pending";
export const TERMINATION_NODE = "file-termination";
export const RECEIPT_NODE = "receipt";

const pendingTerminationEntries = defineStepEntries(PENDING_TERMINATION_STEP);
const ucpathTransactionEntries = defineStepEntries(UCPATH_TRANSACTION_STEP);

export const pendingSetNode = pendingTerminationEntries.task(PENDING_SET_NODE, UcpathReadPendingTerminationSet, {
  label: "Read Exact Pending Set",
  replay: "checkpoint",
});

export const clearPendingNode = pendingTerminationEntries.transaction(SWEEP_NODE, {
  label: "Clear Pending Terminations",
  prepare: UcpathStagePendingTerminationSweep,
  commit: UcpathDeletePendingTerminations,
  dryRun: "stop-after-prepare",
  probePolicy: "always",
  probeToFenceMaxMs: 90_000,
});

export const fileTerminationNode = ucpathTransactionEntries.transaction(TERMINATION_NODE, {
  label: "File Termination",
  prepare: UcpathStageTermination,
  commit: UcpathCreateTermination,
  dryRun: "stop-after-prepare",
  probePolicy: "always",
  probeToFenceMaxMs: 120_000,
});

export const receiptNode = ucpathTransactionEntries.task(RECEIPT_NODE, SeparationsVerifyTerminationReceipt, {
  label: "Termination Receipt",
  replay: "always-rerun",
});
