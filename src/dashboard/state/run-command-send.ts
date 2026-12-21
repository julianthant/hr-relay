import type { RefObject } from "react";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import type { DashboardCommandRequest } from "../../rules/commands/commands.js";
import { verifyShellCommandEffect } from "../app/commands/command-dispatch.js";
import type { CommandExecutionOptions, CommandOutcome } from "../app/commands/command-executor.js";
import { commandAttemptView } from "../app/commands/command-outcome.js";
import { standaloneRetrySourceMatches } from "../app/commands/retry-source.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";
import type { createRunLaunchService } from "../surfaces/run-start/run-launch-model.js";
import type { LogSelection } from "../surfaces/run-detail/logs/log-selection-model.js";
import type { createRowWait } from "./row-wait.js";
import { commandRowRevision, runCommandRefreshesDay, runCommandState, type CorrectionLaunches, type RunCommandAttempt, type RunCommandOwner } from "./run-command-model.js";
import { commandBlocksDecision, isStandaloneRetry, matchesDecision, replayMatches, type RunDecisionFacts } from "./run-decision-match.js";
import { newestDecision } from "./run-retained-command.js";

export interface RunCommandSession {
  readonly client: DashboardClient;
  readonly row: LogSelection["row"];
  readonly owner: RunCommandOwner;
  readonly binding: DashboardCommandBinding | undefined;
  readonly launch: ReturnType<typeof createRunLaunchService> | undefined;
  readonly corrections: CorrectionLaunches | undefined;
  readonly rowWait: ReturnType<typeof createRowWait>;
  readonly mounted: RefObject<boolean>;
  readonly live: RefObject<LiveRun | undefined>;
  readonly setCommand: (update: (current: RunCommandAttempt | undefined) => RunCommandAttempt | undefined) => void;
}

export interface LiveRun {
  readonly session: RunCommandSession;
  readonly facts: RunDecisionFacts;
  readonly answerable: boolean;
  readonly command: RunCommandAttempt | undefined;
}

const isRetry = (envelope: DashboardCommandRequest) => envelope.family === "run" && envelope.type === "retry";

export function ownsLiveRun({ live, owner }: RunCommandSession): boolean {
  return live.current?.session.owner === owner;
}

export function refuseDecision(binding: DashboardCommandBinding | undefined, commandId: string): void {
  binding?.feedback({ kind: "refused", commandId, reason: "not-attempted",
    feedback: formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_REFUSED", {})) });
}

function sendableBinding(session: RunCommandSession, envelope: DashboardCommandRequest): DashboardCommandBinding | undefined {
  const { binding, client, mounted } = session;
  const live = session.live.current;
  const current = live?.session.binding;
  if (!mounted.current || live?.facts.workflowAvailable !== true || !ownsLiveRun(session)) return undefined;
  if (binding === undefined || binding.scope.readOnlyReason !== undefined || binding.scope.client !== client
    || current?.scope !== binding.scope || envelope.requestedBy !== binding.scope.actorId) return undefined;
  return isRetry(envelope) && current.authority.dayState.day.state !== "loaded" ? undefined : binding;
}

function settledAttempt(owner: RunCommandOwner, envelope: DashboardCommandRequest, outcome: CommandOutcome): RunCommandAttempt {
  return { owner, envelope, state: runCommandState(commandAttemptView(outcome)),
    feedback: outcome.kind === "confirmed" ? "Decision confirmed" : "feedback" in outcome ? outcome.feedback.text : undefined };
}

function refreshAfter(session: RunCommandSession, binding: DashboardCommandBinding, envelope: DashboardCommandRequest, outcome: CommandOutcome): void {
  const { live, mounted, row, rowWait } = session;
  const view = commandAttemptView(outcome), current = live.current;
  if (current === undefined || !runCommandRefreshesDay(view, envelope.type)) return;
  const actedOn = view.view === "landed" ? commandRowRevision(envelope, row.runId) : undefined;
  if (actedOn === undefined) {
    current.session.binding?.authority.dayState.refresh();
    return;
  }
  rowWait.wait(actedOn, current.facts.row.rowRevision, () => {
    const latest = live.current;
    if (latest === undefined || latest.facts.row.rowRevision > actedOn) return;
    if (mounted.current && ownsLiveRun(session) && latest.session.binding?.scope === binding.scope) binding.authority.dayState.refresh();
  });
}

function publishRunCommand(session: RunCommandSession, binding: DashboardCommandBinding, envelope: DashboardCommandRequest) {
  const { live, mounted, owner, setCommand } = session;
  return (outcome: CommandOutcome) => {
    if (!mounted.current) return;
    const settled = settledAttempt(owner, envelope, outcome);
    setCommand(current => current?.owner === owner ? settled : current);
    if (!ownsLiveRun(session)) return;
    live.current?.session.binding?.feedback(outcome);
    refreshAfter(session, binding, envelope, outcome);
  };
}

export async function sendRunCommand(session: RunCommandSession, envelope: DashboardCommandRequest, replay = false): Promise<void> {
  const { client, corrections, launch, live, owner, row, setCommand } = session;
  const binding = sendableBinding(session, envelope);
  if (binding === undefined || live.current === undefined) return;
  if (replay && !replayMatches(live.current.facts, envelope)) {
    refuseDecision(binding, envelope.commandId);
    return;
  }

  setCommand(() => ({ owner, envelope, state: "pending" }));
  const publish = publishRunCommand(session, binding, envelope);
  const day = binding.authority.day;
  const readbackScope = isStandaloneRetry(live.current.facts, envelope) ? { day, standalone: row } : day;
  const options: CommandExecutionOptions = { scope: binding.scope, publish,
    readback: (input, reply) => verifyShellCommandEffect(client, readbackScope, input, reply) };
  if (envelope.family === "start" && launch !== undefined) await launch.submit(envelope, binding, corrections?.get(row.runId)?.plan, publish);
  else if (replay) await binding.executor.replay(envelope.commandId, options);
  else await binding.executor.execute(envelope, options);
}

function currentRetrySource(current: LiveRun, envelope: DashboardCommandRequest): boolean {
  const { facts, answerable, session } = current, { detail, row } = facts;
  const revision = session.binding?.authority.dayState.queueRowRevision(row.runId);
  return answerable && envelope.family === "run" && envelope.type === "retry" && isStandaloneRetry(facts, envelope)
    && (revision ?? row.rowRevision) === row.rowRevision
    && detail !== undefined && standaloneRetrySourceMatches(row, detail, envelope.target);
}

export function retainedRetryCheck(current: LiveRun, commandId: string) {
  const { session, facts } = current;
  const newest = newestDecision(session.binding, facts);
  if (newest?.envelope.commandId !== commandId || newest.attempt.state !== "settled"
    || !currentRetrySource(current, newest.envelope)) return undefined;
  const { outcome } = newest.attempt;
  const reply = outcome?.reply;
  return outcome?.kind === "uncertain" && outcome.commandId === commandId && reply !== undefined && "state" in reply
    && (reply.state === "applied" || reply.state === "already-applied") && reply.commandId === commandId
    ? { envelope: newest.envelope, reply } : undefined;
}

export async function checkRunRetry(session: RunCommandSession, commandId: string): Promise<void> {
  const { client, live, owner, row, setCommand } = session;
  const current = live.current;
  if (current === undefined) return;
  const retained = retainedRetryCheck(current, commandId);
  if (retained === undefined) return;
  const { envelope, reply } = retained;
  const binding = sendableBinding(session, envelope);
  if (binding === undefined) return;
  const publish = publishRunCommand(session, binding, envelope);
  await binding.executor.check(commandId, {
    scope: binding.scope,
    observe: input => {
      if (input !== envelope) return Promise.resolve(undefined);
      setCommand(() => ({ owner, envelope, state: "pending" }));
      return Promise.resolve(reply);
    },
    readback: async (input, result) => {
      const verification = await verifyShellCommandEffect(client, { day: binding.authority.day, standalone: row }, input, result);
      const latest = live.current;
      if (latest === undefined || sendableBinding(session, envelope) !== binding || latest.session.binding?.executor !== binding.executor
        || !currentRetrySource(latest, envelope)
        || latest.facts.row.traceId !== row.traceId || latest.facts.row.attempt !== row.attempt) {
        return { state: "mismatch", evidence: "retry-source-replaced" };
      }
      return verification;
    },
    publish: outcome => { if (outcome.kind !== "refused") publish(outcome); },
  });
}

export function dispatchRunCommand(session: RunCommandSession, envelope: DashboardCommandRequest): void {
  const { live, owner } = session;
  if (live.current !== undefined) live.current = { ...live.current, command: { owner, envelope, state: "pending" } };
  void sendRunCommand(session, envelope);
}

export function decisionHeld({ live, owner }: RunCommandSession, facts: RunDecisionFacts): boolean {
  const command = live.current?.command;
  return command?.owner === owner && commandBlocksDecision(facts, command);
}

export function dispatchIfDecisionCurrent(live: RefObject<LiveRun | undefined>, envelope: DashboardCommandRequest): void {
  const current = live.current;
  if (current === undefined) return;
  const { session, facts, answerable } = current;
  const dayLoaded = !isRetry(envelope) || session.binding?.authority.dayState.day.state === "loaded";
  if (session.mounted.current && answerable && dayLoaded && matchesDecision(facts, envelope) && !decisionHeld(session, facts)) dispatchRunCommand(session, envelope);
  else refuseDecision(session.binding, envelope.commandId);
}
