import { useCallback, useMemo, useRef, useState } from "react";
import { WorkerSetupRefusalCodeSchema } from "../../../../models/run/worker-control.js";
import type { ActionDescriptorWire } from "../../../../models/dashboard/actions.js";
import { batchMemberRetryAction } from "../../../app/commands/command-dispatch.js";
import { formatTimeWithSeconds } from "../../../lib/date-format.js";
import { useDashboardClient, useDashboardCommandBinding } from "../../../state/client-context-model.js";
import { READ_ONLY_REASONS } from "../../../state/dashboard-access-model.js";
import { useRunWiring, type RunWiringConfirm } from "../../../state/run-wiring-adapter.js";
import type { RunLogProjection, RunLogSnapshot } from "../../../state/run-log-adapter.js";
import { reconcileLaunchRetry } from "../../../state/run-log-notes.js";
import type { DashboardActionHandler } from "../../shared/actions/actions.js";
import { SYSTEM_NAME } from "../../../../models/dashboard/status-vocabulary.js";
import { linkedRunEntries } from "../linked-runs-model.js";
import { withoutRepeatedFacts, type LogDecisionCommand, type LogStep, type UnconfirmedAnswer } from "./log-feed-model.js";
import type { LogDecisionHandler } from "./log-feed-entry.js";
import { isCancelOption, type LogDecision } from "./log-decision-model.js";
import { claimedLogView, type ClaimedLogView } from "./duo-wait-model.js";
import { rerunAction, type LogSelection } from "./log-selection-model.js";
import { hasCurrentStep, pauseTimeline, runStatusTimeline, unclaimedTimeline } from "./log-timeline-model.js";

export type RunResource = ReturnType<typeof useRunWiring>;
export type RunDetail = RunLogSnapshot["detail"];
export type DryRunPreview = NonNullable<RunLogSnapshot["logs"]["dryRunPreview"]>;
type Row = LogSelection["row"];
type Binding = ReturnType<typeof useDashboardCommandBinding>;
export const dryRunPreviewShown = (preview: DryRunPreview | undefined): preview is DryRunPreview =>
  preview?.state === "available" || preview?.state === "unavailable" && preview.reason !== "preview-not-completed";
export const reviewSectionAvailable = (snapshot: RunLogSnapshot | undefined): boolean => snapshot?.detail.availableSections.includes("review") === true;

function withoutConfirm(action: ActionDescriptorWire): ActionDescriptorWire {
  if (action.kind !== "command") return action;
  const { confirm: _confirm, ...direct } = action;
  return direct;
}

function withFindings({ steps, ucpathFindings }: RunLogProjection): readonly LogStep[] {
  if (!ucpathFindings) return steps;
  const { stepId, presentation } = ucpathFindings;
  return steps.map(step => step.id !== stepId ? step : { ...step, entries: step.entries.map(entry =>
    entry.kind === "decision" && entry.id === stepId ? { ...entry, decision: { ...entry.decision, findings: presentation } } : entry) });
}

function shownRun({ snapshot, projection: logs }: Pick<RunResource, "snapshot" | "projection">, row: Row, presentationRow: Row | undefined): RunLogProjection {
  if (snapshot === undefined || logs === undefined) return { steps: [], timeline: [] };
  const { pauseControl, interrupt, status } = row;
  const timeline = snapshot.detail.outcome.state === "terminal" ? logs.timeline
    : runStatusTimeline(pauseTimeline(logs.timeline, pauseControl?.state, interrupt), status);
  const steps = withoutRepeatedFacts(withFindings(logs));
  return { ...logs, steps: presentationRow === undefined ? steps : reconcileLaunchRetry(steps, presentationRow), timeline };
}

function claimedView(projection: ClaimedLogView, row: Pick<Row, "updatedAt" | "status">, duoWait: Extract<Row["operatorWait"], { state: "present" }> | undefined): ClaimedLogView {
  const view = claimedLogView(projection, { time: formatTimeWithSeconds(row.updatedAt), ...(duoWait === undefined ? {} : { duoSystem: SYSTEM_NAME[duoWait.system] }) });
  return { ...view, timeline: runStatusTimeline(view.timeline, row.status) };
}

function currentView(projection: RunLogProjection, row: Row, detail: RunDetail, duoWait: Parameters<typeof claimedView>[2]): ClaimedLogView {
  if (detail.outcome.state === "terminal") return projection;
  const { status, pauseControl } = row;
  if (duoWait === undefined && (status === "running" || status === "queued") && !hasCurrentStep(detail)) {
    return { ...projection, timeline: unclaimedTimeline(projection.timeline) };
  }
  const claimed = pauseControl?.state !== "paused" && (status === "running" || status === "awaiting-approval");
  return claimed || duoWait !== undefined ? claimedView(projection, row, duoWait) : projection;
}

function setupProblemOf(row: Row): string | undefined {
  const startup = row.notStarting;
  return startup !== undefined && WorkerSetupRefusalCodeSchema.safeParse(startup.code).success ? startup.summary : undefined;
}

export function useRunLogData(selection: LogSelection, confirm: RunWiringConfirm | undefined, initialStepId: string | undefined) {
  const client = useDashboardClient(), { row } = selection;
  const searchNotes = useMemo(() => client.searchRunLogs?.bind(client, row.runId), [client, row.runId]);
  const binding = useDashboardCommandBinding();
  const resource = useRunWiring(client, selection, binding, confirm);
  const { snapshot, projection: logs } = resource, presentationRow = binding?.authority.dayState.day.state === "loaded" ? row : selection.heldLogRow;
  const projection = useMemo(() => shownRun({ snapshot, projection: logs }, row, presentationRow), [snapshot, logs, row, presentationRow]);
  const setupProblem = setupProblemOf(row);
  const duoWait = setupProblem === undefined && row.operatorWait.state === "present" ? row.operatorWait : undefined;
  const shown = useMemo((): ClaimedLogView => snapshot === undefined ? projection : currentView(projection, row, snapshot.detail, duoWait),
    [snapshot, duoWait, projection, row]);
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

function disableCommands(steps: readonly LogStep[], navigationId: string | undefined, sample: boolean): readonly LogStep[] {
  return steps.map(step => ({ ...step, entries: step.entries.map(entry => {
    if (entry.kind !== "decision" || entry.id === navigationId) return entry;
    const decision: LogDecision = sample && entry.decision.state === "parked" ? { ...entry.decision, preview: true } : entry.decision;
    return { ...entry, decision, disabled: true };
  }) }));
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

function unconfirmedAnswer(command: RunResource["command"], replay: RunResource["replay"], failedLaunch: boolean): UnconfirmedAnswer | undefined {
  if (command === undefined || (command.state !== "uncertain" && !command.replaying)) return undefined;
  return { replay, replaying: command.replaying, failedLaunchRetry: failedLaunch && command.envelope.type === "retry" };
}

function cancelRunOf(row: Row, writable: boolean, onAction: DashboardActionHandler | undefined, target: { runId: string; expectedVersion: number }) {
  const cancel = row.actions.find(action => action.kind === "command" && action.command === "cancel");
  return writable && cancel !== undefined && onAction !== undefined ? () => onAction(withoutConfirm(cancel), target) : undefined;
}

export function useFailedRefresh(runId: string, { state, snapshot }: Pick<RunResource, "state" | "snapshot">): boolean {
  const [failed, setFailed] = useState(state === "failed" ? { runId, snapshot } : undefined);
  const same = failed?.runId === runId && failed.snapshot === snapshot;
  const unread = state === "failed" || state === "loading" && same;
  if (unread && !same) setFailed({ runId, snapshot });
  if (!unread && failed !== undefined) setFailed(undefined);
  return unread && snapshot !== undefined;
}

function useStable<A extends unknown[]>(run: ((...args: A) => void) | undefined) {
  const latest = useRef(run);
  latest.current = run;
  const stable = useCallback((...args: A) => latest.current?.(...args), []);
  return run && stable;
}

export function useRunCommands({ selection, resource, binding, onAction, steps }: {
  selection: LogSelection; resource: RunResource; binding: Binding; onAction?: DashboardActionHandler; steps: readonly LogStep[];
}) {
  const { row } = selection;
  const writable = binding?.scope.readOnlyReason === undefined;
  const sample = binding?.scope.readOnlyReason === READ_ONLY_REASONS.sample;
  const target = useMemo(() => ({ runId: row.runId, expectedVersion: row.rowRevision }), [row.runId, row.rowRevision]);
  const retry = retryActionOf(row, resource);
  const batchRetry = batchMemberRetryAction(row);
  const failure = row.parent === null && batchRetry === undefined && resource.failure?.decision?.type === "failed-retryable" ? resource.failure : undefined;
  const rerun = useMemo(() => failureRerun(failure, selection, onAction), [failure, selection, onAction]);
  const blocked = rerun === undefined ? failure?.failureId : undefined;
  const visibleSteps = useMemo(() => writable ? disableRetry(steps, blocked) : disableCommands(steps, rerun === undefined ? undefined : failure?.failureId, sample),
    [steps, blocked, writable, sample, rerun, failure?.failureId]);
  const { command, commandEntryId, replay } = resource;
  const unconfirmed = useMemo(() => unconfirmedAnswer(command, replay, row.failedLaunch === true), [command, replay, row.failedLaunch]);
  const shown = useMemo(() => placeCommand(visibleSteps, commandEntryId, command === undefined || command.state === "uncertain" || command.replaying ? undefined
    : { state: command.state, feedback: command.feedback }),
    [visibleSteps, commandEntryId, command]);
  const decide = useStable<Parameters<LogDecisionHandler>>((id, option, answer) => {
    if (failure?.failureId === id) {
      if (option.send.via === "action" && option.send.actionKey === failure.retry?.key) rerun?.run();
      return;
    }
    if (!writable) return;
    if (option.send.via !== "row-action") { resource.onDecision?.(id, option, answer); return; }
    const key = option.send.actionKey;
    const action = row.actions.find(candidate => candidate.key === key);
    if (action !== undefined) void onAction?.(isCancelOption(option) ? withoutConfirm(action) : action, target);
  });
  const retryRun = useCallback(() => {
    if (retry !== undefined) void onAction?.(retry, { runId: row.runId, expectedVersion: row.rowRevision });
  }, [retry, onAction, row.runId, row.rowRevision]);
  return {
    decide, navigationDecision: !writable && rerun !== undefined, steps: shown.steps, looseCommand: shown.loose, unconfirmed,
    retry, retryRun, batchRetry, retryEnabled: writable && retryEnabledOf(resource, binding, onAction),
    cancelRun: useStable(cancelRunOf(row, writable, onAction, target)),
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
