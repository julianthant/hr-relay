import type { RunDetailWire } from "../../../models/dashboard/run-detail.js";
import type { QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import type { ActionTarget } from "../../surfaces/shared/actions/actions.js";
import { lookupBatchId } from "../../surfaces/queue/queue-items-model.js";
import type { CommandAction } from "./command-dispatch.js";

export function childRetrySourceMatches(detail: RunDetailWire, target: ActionTarget): boolean {
  return detail.runId === target.runId && detail.rowRevision.valueOf() === target.expectedVersion.valueOf()
    && (detail.header.status === "failed" || detail.header.status === "cancelled" && detail.filingAttempts !== undefined) && detail.header.parentRunId !== undefined;
}

export function batchMemberRetrySourceMatches(row: QueueSurfaceWire, target: ActionTarget): boolean {
  return row.runId === target.runId && row.rowRevision.valueOf() === target.expectedVersion.valueOf()
    && row.status === "failed" && lookupBatchId(row) !== undefined;
}

export function failedLaunchSourceMatches(row: QueueSurfaceWire, target: ActionTarget): boolean {
  return row.runId === target.runId && row.rowRevision.valueOf() === target.expectedVersion.valueOf()
    && row.parent === null && row.status === "interrupted" && row.failedLaunch === true;
}

export function batchMemberRetryAction(row: QueueSurfaceWire): CommandAction | undefined {
  if (!batchMemberRetrySourceMatches(row, { runId: row.runId, expectedVersion: row.rowRevision })) return undefined;
  return row.actions.find((action): action is CommandAction => action.kind === "command" && action.command === "retry"
    && action.key === "retry-batch-member" && action.expectedVersion === row.rowRevision && action.placement.includes("banner"));
}
