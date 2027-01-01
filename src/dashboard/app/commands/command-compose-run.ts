import { isQueueMember } from "../../../models/dashboard/queue-parent.js";
import { renameDraftProblem } from "../../surfaces/run-detail/identity/rename-draft.js";
import { ready, refused, sameServed, type ComposeInput } from "./command-compose.js";
import type { ComposedCommand } from "./command-dispatch.js";
import { batchMemberRetryAction, failedLaunchSourceMatches } from "./retry-source.js";

function rowRetryServed({ action, target, context }: ComposeInput): boolean {
  const row = context.retryRow;
  if (row === undefined || row.workflowUnavailable || action.expectedVersion !== target.expectedVersion
    || !row.actions.some(served => sameServed(served, action))) return false;
  if (action.key === "retry-launch") return failedLaunchSourceMatches(row, target);
  return context.source === "queue" && action.key === "retry-member" && row.runId === target.runId
    && row.status === "failed" && isQueueMember(row) && row.rowRevision === target.expectedVersion;
}

function childRetryServed({ action, target, context }: ComposeInput): boolean {
  const served = context.childRetry;
  return context.source === "run-detail" && served?.kind === "command" && served.command === "retry"
    && served.key === "retry-child" && action.expectedVersion === target.expectedVersion && sameServed(action, served);
}

function batchMemberRetryServed({ action, target, context }: ComposeInput): boolean {
  const row = context.batchMemberRetry;
  const served = row === undefined ? undefined : batchMemberRetryAction(row);
  return context.source === "run-detail" && row?.runId === target.runId && row.rowRevision === target.expectedVersion
    && served !== undefined && sameServed(served, action);
}

export function composeRetry(input: ComposeInput): ComposedCommand {
  if (!rowRetryServed(input) && !childRetryServed(input) && !batchMemberRetryServed(input)) {
    return refused("Open Rerun to review steps and values before starting a new run.");
  }
  const { runId, expectedVersion } = input.target;
  return ready({ ...input.envelope, family: "run", type: "retry", target: { runId, expectedVersion } });
}

export function composeRunLifecycle({ action, target, envelope }: ComposeInput): ComposedCommand {
  return ready({ ...envelope, family: "run", type: action.command, target: { runId: target.runId, expectedVersion: action.expectedVersion } });
}

export function composeRename({ action, target, context, envelope }: ComposeInput): ComposedCommand {
  const answer = context.renameAnswer;
  if (answer === undefined) return refused("no name was supplied; the rename dialog owns that value and nothing here may author one");
  const displayName = answer.trim();
  const problem = displayName.length > 0 ? renameDraftProblem(answer) : undefined;
  if (problem !== undefined) return refused(problem);
  return ready({ ...envelope, family: "run", type: "rename",
    target: { runId: target.runId, expectedVersion: action.expectedVersion }, payload: { displayName } });
}
