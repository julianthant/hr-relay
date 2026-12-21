import { useCallback, useSyncExternalStore } from "react";
import type { QueueSurfaceWire } from "../../models/dashboard/projection.js";
import type { CommandResult, DashboardCommandRequest } from "../../rules/commands/commands.js";
import { verifyShellCommandEffect } from "../app/commands/command-dispatch.js";
import type { RunRequest } from "../app/commands/command-effect-reply.js";
import type { CommandExecutionReply, CommandExecutor } from "../app/commands/command-executor.js";
import { READBACK_READ_DEADLINE_MS } from "../app/commands/command-readback.js";
import { rootRetrySourceMatches, standaloneRetrySourceMatches } from "../app/commands/retry-source.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import { unslottedReads } from "../client/index.js";
import { readWithDeadline } from "../client/read-deadline.js";
import { publishRunCommand, sendableBinding, type LiveRun, type RunCommandSession } from "./run-command-send.js";
import type { RunCommandAttempt } from "./run-command-model.js";
import { newestDecision } from "./run-retained-command.js";

type RetryRequest = RunRequest & { type: "retry" };
type RetainedRetry = Readonly<{ envelope: RetryRequest; reply: CommandResult | undefined; source: QueueSurfaceWire }>;

function currentRetrySource(current: LiveRun, envelope: DashboardCommandRequest, source: QueueSurfaceWire): envelope is RetryRequest {
  const { facts, answerable, session } = current, { detail, row, workflow, failure } = facts;
  const revision = session.binding?.authority.dayState.queueRowRevision(row.runId);
  return answerable && envelope.family === "run" && envelope.type === "retry"
    && revision === row.rowRevision && failure?.recovery === undefined
    && (envelope.source === "run-detail" || envelope.source === "queue" && row.status === "cancelled")
    && detail !== undefined && rootRetrySourceMatches(row, detail, envelope.target)
    && standaloneRetrySourceMatches(source, detail, envelope.target, workflow);
}

function landedReply(reply: CommandExecutionReply, commandId: string): reply is Extract<CommandResult, { state: "applied" | "already-applied" }> {
  return "state" in reply && (reply.state === "applied" || reply.state === "already-applied") && reply.commandId === commandId;
}

function retainedRetryCheck(current: LiveRun, commandId: string): RetainedRetry | undefined {
  const newest = newestDecision(current.session.binding, current.facts);
  const envelope = newest?.envelope;
  const source = newest?.attempt.scope.standaloneRetrySource;
  if (newest === undefined || envelope?.commandId !== commandId || newest.attempt.state !== "settled"
    || source === undefined || !currentRetrySource(current, envelope, source)) return undefined;
  const { outcome } = newest.attempt;
  if (outcome?.kind !== "uncertain" || outcome.commandId !== commandId) return undefined;
  if (outcome.reply === undefined) return { envelope, reply: undefined, source };
  return landedReply(outcome.reply, commandId) ? { envelope, reply: outcome.reply, source } : undefined;
}

function stillCurrent(session: RunCommandSession, binding: DashboardCommandBinding, { envelope, source }: RetainedRetry, view: object): boolean {
  const latest = session.live.current, { row } = session;
  return latest?.retryView === view && sendableBinding(session, envelope) === binding && latest.session.binding?.executor === binding.executor
    && currentRetrySource(latest, envelope, source) && latest.facts.row.traceId === row.traceId && latest.facts.row.attempt === row.attempt;
}

async function recordedRetry(client: RunCommandSession["client"], { commandId, target }: RetryRequest, current: () => boolean): Promise<CommandResult | undefined> {
  const recorded = await readWithDeadline(signal => (unslottedReads(client, signal) ?? client)
    .retryCommandResult(commandId, target, signal), "READBACK_DEADLINE", READBACK_READ_DEADLINE_MS);
  if (recorded.state !== "recorded" || recorded.commandId !== commandId || recorded.target.runId !== target.runId
    || recorded.target.expectedVersion !== target.expectedVersion || !current()) return undefined;
  return { state: "already-applied", commandId: recorded.commandId,
    affectedTargets: [{ family: "run", runId: recorded.target.runId }, { family: "run", runId: recorded.successorRunId }] };
}

async function checkRunRetry(session: RunCommandSession, commandId: string, view: object): Promise<void> {
  const { client, live, mounted, owner, setCommand } = session;
  const active = live.current;
  const retained = active?.retryView === view ? retainedRetryCheck(active, commandId) : undefined;
  if (active === undefined || retained === undefined) return;
  const { envelope, reply, source } = retained;
  const binding = sendableBinding(session, envelope);
  if (binding === undefined || !stillCurrent(session, binding, retained, view)) return;
  const current = () => stillCurrent(session, binding, retained, view);
  const publish = publishRunCommand(session, binding, envelope);
  await binding.executor.check(commandId, {
    scope: binding.scope,
    current,
    observe: input => {
      if (input !== envelope) return Promise.resolve(undefined);
      setCommand(() => ({ owner, envelope, state: "pending" }));
      return reply === undefined ? recordedRetry(client, envelope, current) : Promise.resolve(reply);
    },
    readback: (input, result) => current()
      ? verifyShellCommandEffect(client, { day: binding.authority.day, standalone: source, workflow: active.facts.workflow }, input, result)
      : Promise.resolve({ state: "mismatch", evidence: "retry-source-replaced" }),
    publish: outcome => {
      if (outcome.kind === "refused") return;
      if (current()) publish(outcome);
      else if (mounted.current) setCommand(previous => previous?.envelope === envelope ? undefined : previous);
    },
  });
}

export function usePendingRetrySettlement(executor: CommandExecutor | undefined, commandId: string | undefined): void {
  const pending = useCallback(() => commandId !== undefined && executor?.retainedAttempts()
    .some(attempt => attempt.request.commandId === commandId && attempt.state === "pending") === true, [commandId, executor]);
  const subscribe = useCallback((changed: () => void) => {
    let active = true;
    if (commandId !== undefined && pending()) void executor?.whenSettled(commandId).then(() => { if (active) changed(); });
    return () => { active = false; };
  }, [commandId, executor, pending]);
  useSyncExternalStore(subscribe, pending);
}

export function useRetryCheck(current: LiveRun, shown: RunCommandAttempt | undefined) {
  const { session, retryView } = current;
  const id = shown?.state === "uncertain" ? shown.envelope.commandId : undefined;
  const check = useCallback(() => { if (id !== undefined) void checkRunRetry(session, id, retryView); }, [id, session, retryView]);
  return id !== undefined && retainedRetryCheck(current, id) !== undefined ? check : undefined;
}
