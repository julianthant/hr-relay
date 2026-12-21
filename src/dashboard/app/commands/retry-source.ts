import type { FailureDetailWire, RunDetailWire } from "../../../models/dashboard/run-detail.js";
import type { QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import type { ActionTarget } from "../../surfaces/shared/actions/actions.js";
import { lookupBatchId } from "../../surfaces/queue/queue-items-model.js";
import { hasPdfRosterChoice } from "../../surfaces/run-start/run-start-roster-model.js";
import type { WorkflowCatalogEntry } from "../../surfaces/workflows/workflow-catalog-model.js";
import type { CommandAction } from "./command-dispatch.js";

export type StandaloneRetryFacts = Readonly<{
  row: QueueSurfaceWire;
  detail: RunDetailWire | undefined;
  failure: FailureDetailWire | undefined;
  workflow: WorkflowCatalogEntry | undefined;
}>;

export function readingRetryCapability(row: QueueSurfaceWire, workflow: WorkflowCatalogEntry | undefined): boolean | undefined {
  if (row.parent !== null || row.workflowUnavailable === true || workflow?.id !== row.workflowId
    || workflow.source !== "served" || workflow.launch.state !== "served" || workflow.served?.workflowId !== row.workflowId
    || workflow.served.version !== row.descriptorVersion) return undefined;
  return hasPdfRosterChoice(workflow.served.uploadRun);
}

export function rootRetrySourceMatches(row: QueueSurfaceWire, detail: RunDetailWire, target: ActionTarget): boolean {
  const { header } = detail;
  return row.parent === null && (row.status === "failed" || row.status === "cancelled") && row.workflowUnavailable !== true
    && row.runId === target.runId && row.rowRevision === target.expectedVersion
    && detail.runId === row.runId && header.runId === row.runId && detail.rowRevision === row.rowRevision
    && header.workflowId === row.workflowId && header.parentRunId === undefined && header.status === row.status
    && header.workflowUnavailable !== true && header.traceId === row.traceId && header.attempt === row.attempt;
}

export function cancelledStandaloneRetryAction(row: QueueSurfaceWire, target: ActionTarget): CommandAction | undefined {
  if (row.parent !== null || row.status !== "cancelled" || row.workflowUnavailable === true
    || row.runId !== target.runId || row.rowRevision !== target.expectedVersion) return undefined;
  return row.actions.find((action): action is CommandAction => action.kind === "command" && action.command === "retry"
    && action.key === "retry" && action.expectedVersion === target.expectedVersion
    && action.placement.includes("footer") && action.placement.includes("menu"));
}

export function standaloneRetrySourceMatches(row: QueueSurfaceWire, detail: RunDetailWire, target: ActionTarget, workflow?: WorkflowCatalogEntry): boolean {
  return rootRetrySourceMatches(row, detail, target) && (row.status === "cancelled"
    ? cancelledStandaloneRetryAction(row, target) !== undefined : readingRetryCapability(row, workflow) === true);
}

export function standaloneRetryAction(facts: StandaloneRetryFacts, target: ActionTarget) {
  return readingRetryCapability(facts.row, facts.workflow) === true ? failedRootRetryAction(facts, target) : undefined;
}

export function failedRootRetryAction({ row, detail, failure }: Pick<StandaloneRetryFacts, "row" | "detail" | "failure">, target: ActionTarget) {
  if (row.status !== "failed" || detail === undefined || !rootRetrySourceMatches(row, detail, target) || failure === undefined) return undefined;
  const retry = failure.retry;
  if (retry === undefined || retry.expectedVersion !== target.expectedVersion || !offersFailureRetry(failure)) return undefined;
  return failure.runId === row.runId && failure.workflowId === row.workflowId && failure.attempt === row.attempt
    && failure.traceId === row.traceId && failure.writeState === "not-attempted" && failure.recovery === undefined ? retry : undefined;
}

function offersFailureRetry({ decision, retry }: FailureDetailWire): boolean {
  return retry?.kind === "command" && retry.command === "retry" && retry.key === "retry-failed-step"
    && decision?.type === "failed-retryable" && decision.answer === undefined
    && decision.options.some(({ id, send, input, confirm }) => id === "retry" && send.via === "action" && send.actionKey === retry.key
      && input === undefined && confirm === undefined);
}

export function childRetrySourceMatches(detail: RunDetailWire, target: ActionTarget): boolean {
  return detail.runId === target.runId && detail.rowRevision.valueOf() === target.expectedVersion.valueOf()
    && (detail.header.status === "failed" || detail.header.status === "cancelled" && detail.filingAttempts !== undefined) && detail.header.parentRunId !== undefined;
}

export function batchMemberRetrySourceMatches(row: QueueSurfaceWire, target: ActionTarget): boolean {
  return row.runId === target.runId && row.rowRevision.valueOf() === target.expectedVersion.valueOf()
    && row.status === "failed" && lookupBatchId(row) !== undefined;
}

export function batchMemberRetryAction(row: QueueSurfaceWire): CommandAction | undefined {
  if (!batchMemberRetrySourceMatches(row, { runId: row.runId, expectedVersion: row.rowRevision })) return undefined;
  return row.actions.find((action): action is CommandAction => action.kind === "command" && action.command === "retry"
    && action.key === "retry-batch-member" && action.expectedVersion === row.rowRevision && action.placement.includes("banner"));
}
