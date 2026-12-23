import { useCallback, useMemo, useState } from "react";
import { WorkerSetupRefusalCodeSchema } from "../../../../models/run/worker-control.js";
import type { ActionDescriptorWire } from "../../../../models/dashboard/actions.js";
import { batchMemberRetryAction } from "../../../app/commands/command-dispatch.js";
import { formatTimeWithSeconds } from "../../../lib/date-format.js";
import { useDashboardClient, useDashboardCommandBinding } from "../../../state/client-context-model.js";
import { projectRunLogs, useRunWiring, type RunWiringConfirm } from "../../../state/run-wiring-adapter.js";
import type { RunLogSnapshot } from "../../../state/run-log-adapter.js";
import type { DashboardActionHandler } from "../../shared/actions/actions.js";
import { SYSTEM_NAME } from "../../../../models/dashboard/status-vocabulary.js";
import { linkedRunEntries } from "../linked-runs-model.js";
import { withoutRepeatedFacts, type LogDecisionCommand, type LogStep } from "./log-feed-model.js";
import type { LogDecisionHandler } from "./log-feed.js";
import { isCancelOption } from "./log-decision-model.js";
import { claimedLogView, type ClaimedLogView } from "./duo-wait-model.js";
import { rerunAction, type LogSelection } from "./log-selection-model.js";
import { pauseTimeline, runStatusTimeline } from "./log-timeline-model.js";

export type RunResource = ReturnType<typeof useRunWiring>;
export type RunDetail = RunLogSnapshot["detail"];
export type DryRunPreview = NonNullable<RunLogSnapshot["logs"]["dryRunPreview"]>;
type Row = LogSelection["row"];
type Binding = ReturnType<typeof useDashboardCommandBinding>;
type Client = ReturnType<typeof useDashboardClient>;

export const dryRunPreviewShown = (preview: DryRunPreview | undefined): preview is DryRunPreview =>
  preview?.state === "available" || preview?.state === "unavailable" && preview.reason !== "preview-not-completed";

export const reviewSectionAvailable = (snapshot: RunLogSnapshot | undefined): boolean => snapshot?.detail.availableSections.includes("review") === true;

function withoutConfirm(action: ActionDescriptorWire): ActionDescriptorWire {
  if (action.kind !== "command") return action;
  const { confirm: _confirm, ...direct } = action;
  return direct;
}

function projectRun(snapshot: RunLogSnapshot | undefined, client: Client, row: Row): ReturnType<typeof projectRunLogs> {
  if (snapshot === undefined) return { steps: [], timeline: [] };
  const logs = projectRunLogs(snapshot, client);
  const { pauseControl, interrupt, status } = row;
  return { ...logs, steps: withoutRepeatedFacts(logs.steps), timeline: runStatusTimeline(pauseTimeline(logs.timeline, pauseControl?.state, interrupt), status, snapshot.detail.decision?.type) };
}

function claimedView(projection: ClaimedLogView, row: Pick<Row, "updatedAt" | "status">, duoWait: Extract<Row["operatorWait"], { state: "present" }> | undefined): ClaimedLogView {
  const view = claimedLogView(projection, { time: formatTimeWithSeconds(row.updatedAt), ...(duoWait === undefined ? {} : { duoSystem: SYSTEM_NAME[duoWait.system] }) });
  return { ...view, timeline: runStatusTimeline(view.timeline, row.status, undefined) };
}

function setupProblemOf(row: Row): string | undefined {
  const startup = row.notStarting;
  return startup !== undefined && WorkerSetupRefusalCodeSchema.safeParse(startup.code).success ? startup.summary : undefined;
}

export function useRunLogData(selection: LogSelection, confirm: RunWiringConfirm | undefined, initialStepId: string | undefined) {
  const client = useDashboardClient();
  const { row } = selection;
  const searchNotes = useMemo(() => client.searchRunLogs?.bind(client, row.runId), [client, row.runId]);
  const binding = useDashboardCommandBinding();
  const resource = useRunWiring(client, selection, binding, confirm);
  const projection = useMemo(() => projectRun(resource.snapshot, client, row), [resource.snapshot, client, row]);
  const setupProblem = setupProblemOf(row);
  const duoWait = setupProblem === undefined && row.operatorWait.state === "present" ? row.operatorWait : undefined;
  const claimed = row.status === "running" || row.status === "awaiting-approval";
  const shown = useMemo((): ClaimedLogView => resource.snapshot === undefined || !claimed && duoWait === undefined
    ? projection
    : claimedView(projection, { updatedAt: row.updatedAt, status: row.status }, duoWait),
    [resource.snapshot, claimed, duoWait, projection, row.updatedAt, row.status]);
  const failureMissing = resource.missing === true
    || resource.state === "loaded" && initialStepId !== undefined && !projection.steps.some(step => step.id === initialStepId);
  return { binding, resource, searchNotes, projection, shown, setupProblem, duoWait, failureMissing };
}

const retryActionOf = (row: Row, resource: RunResource) => row.parent === null || resource.snapshot?.detail.childRetry !== undefined ? undefined
  : row.actions.find(action => action.kind === "command" && action.command === "retry");

const retryEnabledOf = (resource: RunResource, binding: Binding, onAction: DashboardActionHandler | undefined): boolean => resource.state === "loaded"
  && binding?.authority.dayState.day.state === "loaded" && (resource.command === undefined || resource.command.state === "refused") && onAction !== undefined;

function failureRerun(failure: RunResource["failure"], selection: LogSelection, onAction?: DashboardActionHandler) {
  const { row } = selection;
  if (failure === undefined || failure.runId !== row.runId || failure.writeState !== "not-attempted"
    || row.status !== "failed" || failure.retry?.expectedVersion !== row.rowRevision) return undefined;
  return rerunAction(selection, onAction);
}

function disableCommands(steps: readonly LogStep[], navigationId: string | undefined): readonly LogStep[] {
  return steps.map(step => ({ ...step, entries: step.entries.map(entry =>
    entry.kind === "decision" && entry.id !== navigationId ? { ...entry, disabled: true } : entry) }));
}

function disableRetry(steps: readonly LogStep[], id: string | undefined): readonly LogStep[] {
  if (id === undefined) return steps;
  return steps.map(step => step.id !== id ? step : { ...step, entries: step.entries.map(entry =>
    entry.kind === "decision" && entry.id === id ? { ...entry, disabled: true } : entry) });
}

function placeCommand(steps: readonly LogStep[], entryId: string | undefined, command: LogDecisionCommand | undefined) {
  if (command === undefined) return { steps, loose: undefined };
  let placed = false;
  const marked = steps.map(step => ({ ...step, entries: step.entries.map(entry => {
    if (entry.kind !== "decision" || entry.id !== entryId || entry.decision.served === undefined || entry.decision.answered !== undefined) return entry;
    placed = true;
    return { ...entry, command };
  }) }));
  return placed ? { steps: marked, loose: undefined } : { steps, loose: command };
}

export type AnswerMark = "in-view" | "out-of-view";

function answerMarkOf(command: RunResource["command"], placed: boolean, { seen, left }: Pick<ReturnType<typeof useWatchedNote>, "seen" | "left">): AnswerMark | undefined {
  if (command?.state !== "uncertain" || !placed) return undefined;
  if (!seen) return "out-of-view";
  return left ? "in-view" : undefined;
}

function cancelRunOf(row: Row, writable: boolean, onAction: DashboardActionHandler | undefined, target: { runId: string; expectedVersion: number }) {
  const cancel = row.actions.find(action => action.kind === "command" && action.command === "cancel");
  return writable && cancel !== undefined && onAction !== undefined ? () => onAction(withoutConfirm(cancel), target) : undefined;
}

export function useFailedRefresh(runId: string, { state, snapshot }: Pick<RunResource, "state" | "snapshot">): boolean {
  const [failedRun, setFailedRun] = useState(state === "failed" ? runId : undefined);
  const kept = state === "loading" && failedRun === runId;
  const next = state === "failed" || kept ? runId : undefined;
  if (next !== failedRun) setFailedRun(next);
  return next !== undefined && snapshot !== undefined;
}

function useWatchedNote(commandId: string | undefined) {
  const [seen, setSeen] = useState(false);
  const [leftId, setLeftId] = useState<string>();
  const watch = useCallback((node: HTMLElement | null) => {
    if (node === null) return undefined;
    setSeen(true);
    const observer = new IntersectionObserver(entries => {
      const inView = entries.at(-1)?.isIntersecting === true;
      setSeen(inView);
      if (!inView) setLeftId(commandId);
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      setSeen(false);
    };
  }, [commandId]);
  return { seen, left: commandId !== undefined && leftId === commandId, watch };
}

export function useRunCommands({ selection, resource, binding, onAction, steps }: {
  selection: LogSelection; resource: RunResource; binding: Binding; onAction?: DashboardActionHandler; steps: readonly LogStep[];
}) {
  const { row } = selection;
  const writable = binding?.scope.readOnlyReason === undefined;
  const target = useMemo(() => ({ runId: row.runId, expectedVersion: row.rowRevision }), [row.runId, row.rowRevision]);
  const retry = retryActionOf(row, resource);
  const batchRetry = batchMemberRetryAction(row);
  const failure = row.parent === null && batchRetry === undefined && resource.failure?.decision?.type === "failed-retryable" ? resource.failure : undefined;
  const rerun = useMemo(() => failureRerun(failure, selection, onAction), [failure, selection, onAction]);
  const blocked = rerun === undefined ? failure?.failureId : undefined;
  const visibleSteps = useMemo(() => writable ? disableRetry(steps, blocked) : disableCommands(steps, rerun === undefined ? undefined : failure?.failureId),
    [steps, blocked, writable, rerun, failure?.failureId]);
  const { command, commandEntryId, replay } = resource;
  const { seen, left, watch } = useWatchedNote(command?.envelope.commandId);
  const shown = useMemo(() => placeCommand(visibleSteps, commandEntryId, command === undefined ? undefined
    : { state: command.state, feedback: command.feedback, replay, watch: command.state === "uncertain" ? watch : undefined }),
    [visibleSteps, commandEntryId, command, replay, watch]);
  const decide = useCallback<LogDecisionHandler>((id, option, answer) => {
    if (failure?.failureId === id) {
      if (option.send.via === "action" && option.send.actionKey === failure.retry?.key) rerun?.run();
      return;
    }
    if (!writable) return;
    if (option.send.via !== "row-action") { resource.onDecision?.(id, option, answer); return; }
    const key = option.send.actionKey;
    const action = row.actions.find(candidate => candidate.key === key);
    if (action !== undefined) void onAction?.(isCancelOption(option) ? withoutConfirm(action) : action, target);
  }, [failure, rerun, resource, row.actions, onAction, target, writable]);
  const retryRun = useCallback(() => {
    if (retry !== undefined) void onAction?.(retry, { runId: row.runId, expectedVersion: row.rowRevision });
  }, [retry, onAction, row.runId, row.rowRevision]);
  return {
    decide, navigationDecision: !writable && rerun !== undefined, steps: shown.steps, looseCommand: shown.loose, answerMark: answerMarkOf(command, shown.loose === undefined, { seen, left }),
    retry, retryRun, batchRetry, retryEnabled: writable && retryEnabledOf(resource, binding, onAction),
    cancelRun: cancelRunOf(row, writable, onAction, target),
  };
}

export type RunCommands = ReturnType<typeof useRunCommands>;

export function useRunLinks(selection: LogSelection, onAction: DashboardActionHandler | undefined, onReview: (() => void) | undefined, snapshot: RunLogSnapshot | undefined) {
  const linkedRuns = useMemo(() => linkedRunEntries(selection.row), [selection.row]);
  const rerun = useMemo(() => rerunAction(selection, onAction), [selection, onAction]);
  const reviewAvailable = reviewSectionAvailable(snapshot);
  const recordCount = snapshot?.detail.ocrRecordCount;
  const records = useMemo(() => reviewAvailable && recordCount !== undefined && onReview !== undefined ? { count: recordCount, open: onReview } : undefined, [reviewAvailable, recordCount, onReview]);
  return { linkedRuns, rerun, records };
}
