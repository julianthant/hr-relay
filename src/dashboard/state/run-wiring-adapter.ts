import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { DecisionOptionWire } from "../../models/dashboard/run-decision.js";
import type { RunPanel } from "../../models/dashboard/subscription.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import type { CommandAction } from "../app/commands/command-dispatch.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";
import { createRunLaunchService } from "../surfaces/run-start/run-launch-model.js";
import type { LogDecisionAnswer } from "../surfaces/run-detail/logs/log-decision-model.js";
import type { LogSelection } from "../surfaces/run-detail/logs/log-selection-model.js";
import type { UcpathFoundDecision } from "../surfaces/run-detail/logs/ucpath-found-model.js";
import { createRowWait } from "./row-wait.js";
import { composeAnswer, type ComposeExtras, type RunWiringConfirm } from "./run-answer-send.js";
import { correctionLaunchesFor, type RunCommandAttempt, type RunCommandOwner } from "./run-command-model.js";
import { decisionHeld, dispatchIfDecisionCurrent, sendRunCommand, type LiveRun, type RunCommandSession } from "./run-command-send.js";
import { usePendingRetrySettlement, useRetryCheck } from "./run-retry-check.js";
import { answerDecision } from "./run-decision-answer.js";
import { commandBlocksDecision, isStandaloneRetry, runDecisionFacts, type RunDecisionFacts } from "./run-decision-match.js";
import { keepRunLogs, keptRunLogsState, projectRunLogs, runPanelSnapshot, type RowIdentity, type RunLogAuthority, type RunLogSnapshot } from "./run-log-adapter.js";
import { RunLogIdentityError } from "./run-log-identity.js";
import { identityRefusalReason } from "./run-log-notes.js";
import { newestDecision, retainedDecision, shownCommand } from "./run-retained-command.js";

export { projectRunLogs };
export { commandRowRevision, runCommandRefreshesDay, runCommandState } from "./run-command-model.js";
export type { RunWiringConfirm } from "./run-answer-send.js";

export type RunWiringState = Readonly<{ state: "loading" | "loaded" | "failed"; snapshot?: RunLogSnapshot; error?: string; retryable?: boolean; diagnostic?: unknown }>;

function failedState(diagnostic: unknown, error: string, retryable = false): RunWiringState {
  return { state: "failed", retryable, diagnostic, error };
}

function catalogText(code: "RUN_LOG_DISPLAY_VALUE_UNMAPPED" | "DASHBOARD_READ_FAILED"): string {
  return formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text;
}

function refusedPanelState(error: Extract<RunPanel, { state: "refused" }>["error"]): RunWiringState {
  if (error.code === "LOGS_IDENTITY_REFUSED") return failedState(error, identityRefusalReason(undefined));
  return failedState(error, catalogText(error.code === "RUN_LOG_DISPLAY_VALUE_UNMAPPED" ? "RUN_LOG_DISPLAY_VALUE_UNMAPPED" : "DASHBOARD_READ_FAILED"), error.retryable);
}

type StreamedRun = Readonly<{ client: Pick<DashboardClient, "artifactUrl">; authority: RunLogAuthority; row: RowIdentity; panel: RunPanel | undefined; behind: boolean }>;

function streamedRunState({ client, authority, row, panel, behind }: StreamedRun): RunWiringState {
  if (panel === undefined) return keptRunLogsState(client, authority, row) ?? { state: "loading" };
  if (panel.state === "refused") return refusedPanelState(panel.error);
  try {
    if (behind) throw new RunLogIdentityError("RUN_DETAIL_IDENTITY_MISMATCH");
    const snapshot = runPanelSnapshot(row, panel);
    projectRunLogs(snapshot, client);
    return { state: snapshot.detail.rowRevision >= row.rowRevision ? "loaded" : "loading", snapshot };
  } catch (cause) {
    return failedState(cause, cause instanceof RunLogIdentityError ? identityRefusalReason(cause) : catalogText("DASHBOARD_READ_FAILED"));
  }
}

function useStreamedRun(client: DashboardClient, row: LogSelection["row"], binding: DashboardCommandBinding | undefined): RunWiringState {
  const rows = binding?.authority.dayState.rows, epoch = binding?.authority.epoch, actorId = binding?.scope.actorId;
  const subscribeRows = useCallback((listener: () => void) => rows?.subscribe(listener) ?? (() => undefined), [rows]);
  const panel = useSyncExternalStore(subscribeRows, () => rows?.runPanel(row.runId));
  const authority = useMemo<RunLogAuthority>(() => ({ epoch, actorId }), [epoch, actorId]);
  const { runId, attempt, traceId, workflowId, rowRevision } = row;
  const behind = panel !== undefined && rows?.deliveredBehindRow(panel) === true;
  const value = useMemo(() => streamedRunState({ client, authority, row: { runId, attempt, traceId, workflowId, rowRevision }, panel, behind }),
    [client, authority, runId, attempt, traceId, workflowId, rowRevision, panel, behind]);
  useEffect(() => { if (value.snapshot !== undefined && value.state === "loaded") keepRunLogs(client, authority, value.snapshot); }, [client, authority, value]);
  return value;
}

function useCommandOwner(client: DashboardClient, runId: string, binding: DashboardCommandBinding | undefined): RunCommandOwner {
  const authority = binding?.authority, scope = binding?.scope;
  const day = authority?.day, epoch = authority?.epoch, dayRequest = authority?.dayState.request;
  return useMemo(() => ({ client, runId, day, epoch, dayRequest, scope }), [client, runId, day, epoch, dayRequest, scope]);
}

function useMountedRowWait(): Pick<RunCommandSession, "mounted" | "rowWait"> {
  const mounted = useRef(false);
  const rowWait = useMemo(() => createRowWait(), []);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      rowWait.stop();
    };

  }, [rowWait]);
  return useMemo(() => ({ mounted, rowWait }), [rowWait]);
}

function useCommandSession(client: DashboardClient, row: LogSelection["row"], binding: DashboardCommandBinding | undefined) {
  const owner = useCommandOwner(client, row.runId, binding);
  const lifetime = useMountedRowWait();
  const live = useRef<LiveRun | undefined>(undefined);
  const [command, setCommand] = useState<RunCommandAttempt>();
  const corrections = useMemo(() => binding === undefined ? undefined : correctionLaunchesFor(binding.scope), [binding]);
  const launch = useMemo(() => binding === undefined ? undefined : createRunLaunchService(client, binding.scope.actorId,
    { uuid: () => crypto.randomUUID(), now: () => binding.authority.now() }), [client, binding]);
  const session = useMemo<RunCommandSession>(() => ({ client, row, owner, binding, launch, corrections, live, setCommand, ...lifetime }),
    [client, row, owner, binding, launch, corrections, lifetime]);
  return { session, command };
}

function useShownCommand(session: RunCommandSession, facts: RunDecisionFacts, command: RunCommandAttempt | undefined): RunCommandAttempt | undefined {
  const { owner } = session;
  const newest = newestDecision(session.binding, facts);
  usePendingRetrySettlement(session.binding?.executor, newest !== undefined && isStandaloneRetry(facts, newest.envelope) ? newest.envelope.commandId : undefined);
  const kept = retainedDecision(newest, facts);
  const envelope = kept?.envelope, state = kept?.state, feedback = kept?.feedback;
  const retained = useMemo<RunCommandAttempt | undefined>(() => envelope === undefined || state === undefined ? undefined : { owner, envelope, state, feedback },
    [owner, envelope, state, feedback]);
  return shownCommand({ owner, command, retained, newest }, facts);
}

function useRetries(session: RunCommandSession, facts: RunDecisionFacts, loaded: boolean) {
  const { binding, live } = session;
  return useMemo(() => {
    const retry = (action: CommandAction | undefined, extras: ComposeExtras) => {
      if (!loaded || binding === undefined || action === undefined) return;
      const envelope = composeAnswer(session, binding, action, extras);
      if (envelope !== undefined) dispatchIfDecisionCurrent(live, envelope);
    };
    const childRetry = facts.detail?.childRetry;
    return { onChildRetry: () => retry(childRetry, { childRetry }),
      onBatchMemberRetry: () => retry(facts.batchRetry, { batchMemberRetry: session.row }) };
  }, [loaded, session, binding, live, facts]);
}

function useDecisionAnswers(input: Readonly<{ session: RunCommandSession; facts: RunDecisionFacts; loaded: boolean; workflowLabel: string; confirm: RunWiringConfirm | undefined }>) {
  const { session, facts, loaded, workflowLabel, confirm } = input;
  const preparing = useRef(false);
  const onDecision = useCallback((id: string, picked: DecisionOptionWire, answer: LogDecisionAnswer) => {
    const { binding, live } = session, { detail } = facts;
    if (live.current?.answerable !== true || !loaded || detail === undefined || binding === undefined || decisionHeld(session, facts)) return;
    answerDecision({ session, binding, facts, detail, workflowLabel, confirm, preparing }, id, { picked, answer });
  }, [session, facts, loaded, workflowLabel, confirm]);
  const { parked } = facts;
  const onUcpathDecision = useCallback((decision: UcpathFoundDecision) => {
    if (decision.kind !== "check-again" || parked?.ucpathFindings === undefined
      || decision.transactionNumber !== undefined && !parked.acceptsTransactionId) return;
    const wanted = decision.transactionNumber === undefined ? "check-again" : "saved";
    const option = parked.decision?.options.find(candidate => candidate.id === wanted);
    if (option !== undefined) onDecision(parked.writeIntentId, option, decision.transactionNumber === undefined ? {} : { text: decision.transactionNumber });
  }, [parked, onDecision]);
  return { onDecision, onUcpathDecision };
}

type RunHandlers = ReturnType<typeof useRetries> & ReturnType<typeof useDecisionAnswers>;

function offeredHandlers(facts: RunDecisionFacts, handlers: RunHandlers, answerable: boolean, shown: RunCommandAttempt | undefined): Partial<RunHandlers> {
  if (!answerable || shown !== undefined && commandBlocksDecision(facts, shown)) return {};
  const { detail, batchRetry, parked } = facts;
  const checksParkedWrite = parked?.actions.some(action => action.kind === "command" && action.command === "check-parked-write") === true;
  return { onDecision: handlers.onDecision,
    ...(detail?.childRetry === undefined ? {} : { onChildRetry: handlers.onChildRetry }),
    ...(batchRetry === undefined ? {} : { onBatchMemberRetry: handlers.onBatchMemberRetry }),
    ...(checksParkedWrite ? { onUcpathDecision: handlers.onUcpathDecision } : {}) };
}

function useReplay(session: RunCommandSession, facts: RunDecisionFacts, shown: RunCommandAttempt | undefined, dayLoaded: boolean) {
  const envelope = facts.workflowAvailable && shown?.state === "uncertain" ? shown.envelope : undefined;
  const replay = useCallback(() => { if (envelope !== undefined) void sendRunCommand(session, envelope, true); }, [envelope, session]);
  const retained = session.binding?.executor.retainedAttempts().find(attempt => attempt.request.commandId === envelope?.commandId);
  return envelope === undefined || retained?.scope.standaloneRetrySource !== undefined || isStandaloneRetry(facts, envelope) || envelope.family === "run" && envelope.type === "retry" && !dayLoaded ? undefined : replay;
}

export function useRunWiring(client: DashboardClient, selection: LogSelection, binding: DashboardCommandBinding | undefined, confirm?: RunWiringConfirm) {
  const { row, workflowLabel } = selection;
  const value = useStreamedRun(client, row, binding);
  const { session, command } = useCommandSession(client, row, binding);
  const { snapshot } = value, { corrections, live } = session;
  const loaded = value.state === "loaded", dayLoaded = binding?.authority.dayState.day.state === "loaded";
  const workflow = binding?.authority.catalog.find(entry => entry.id === row.workflowId);
  const facts = useMemo(() => runDecisionFacts({ row, snapshot, loaded, corrections, workflow }), [row, snapshot, loaded, corrections, workflow]);
  const writable = binding?.scope.readOnlyReason === undefined;
  const answerable = writable && facts.workflowAvailable && loaded && facts.detail?.rowRevision.valueOf() === row.rowRevision.valueOf() && dayLoaded;
  const route = binding?.authority.selection.route, executor = binding?.executor, { owner } = session;
  const { runId, rowRevision, traceId, attempt } = row;
  const retryView = useMemo(() => ({ owner, route, executor, answerable, runId, rowRevision, traceId, attempt, workflow }),
    [owner, route, executor, answerable, runId, rowRevision, traceId, attempt, workflow]);
  const current = { session, facts, answerable, command, retryView };
  live.current = current;
  const shown = useShownCommand(session, facts, command);
  const handlers = { ...useRetries(session, facts, loaded && writable), ...useDecisionAnswers({ session, facts, loaded, workflowLabel, confirm }) };
  const replay = useReplay(session, facts, shown, dayLoaded);
  const checkOutcome = useRetryCheck(current, shown);
  const offered = offeredHandlers(facts, handlers, answerable, shown);
  return { ...value, ...offered, command: shown, replay: writable ? replay : undefined, checkOutcome, failure: facts.failure, workflow: facts.workflow };
}
