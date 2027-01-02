import type { RefObject } from "react";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import { ParkedWriteCheckResultSchema, type DashboardCommandRequest } from "../../rules/commands/commands.js";
import { verifyShellCommandEffect } from "../app/commands/command-dispatch.js";
import type { CommandExecutionOptions, CommandOutcome } from "../app/commands/command-executor.js";
import { commandAttemptView } from "../app/commands/command-outcome.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";
import type { createRunLaunchService } from "../surfaces/run-start/run-launch-model.js";
import type { LogSelection } from "../surfaces/run-detail/logs/log-selection-model.js";
import type { createRowWait } from "./row-wait.js";
import { commandRowRevision, runCommandRefreshesDay, runCommandState, type CorrectionLaunches, type RunCommandAttempt, type RunCommandOwner } from "./run-command-model.js";
import { commandBlocksDecision, matchesDecision, replayMatches, type RunDecisionFacts } from "./run-decision-match.js";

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

function settledText(envelope: DashboardCommandRequest, readback: unknown): string {
  if (envelope.type !== "check-parked-write") return "Answer sent.";
  const { code } = ParkedWriteCheckResultSchema.parse(readback);
  return code === "PARKED_CHECK_UNKNOWN" ? "Checked. Still unclear." : formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text;
}

function settledAttempt(owner: RunCommandOwner, envelope: DashboardCommandRequest, outcome: CommandOutcome): RunCommandAttempt {
  return { owner, envelope, state: runCommandState(commandAttemptView(outcome)),
    feedback: outcome.kind === "confirmed" ? settledText(envelope, outcome.readback) : "feedback" in outcome ? outcome.feedback.text : undefined };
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

export async function sendRunCommand(session: RunCommandSession, envelope: DashboardCommandRequest, replay = false): Promise<void> {
  const { client, corrections, launch, live, mounted, owner, row, setCommand } = session;
  const binding = sendableBinding(session, envelope);
  if (binding === undefined || live.current === undefined) return;
  if (replay && !replayMatches(live.current.facts, envelope)) {
    refuseDecision(binding, envelope.commandId);
    return;
  }

  setCommand(() => ({ owner, envelope, state: "pending", replaying: replay }));
  const publish = (outcome: CommandOutcome) => {
    if (!mounted.current) return;
    const settled = settledAttempt(owner, envelope, outcome);
    setCommand(current => current?.owner === owner ? settled : current);
    if (!ownsLiveRun(session)) return;
    if (settled.state === "uncertain" && (envelope.type === "answer-parked-write" || envelope.type === "resolve-write-absent")) {
      binding.refreshRecovery?.();
    }
    live.current?.session.binding?.feedback(outcome);
    refreshAfter(session, binding, envelope, outcome);
  };
  const options: CommandExecutionOptions = { scope: binding.scope, publish,
    readback: (input, reply) => verifyShellCommandEffect(client, binding.authority.day, input, reply) };
  if (envelope.family === "start" && launch !== undefined) await launch.submit(envelope, binding, corrections?.get(row.runId)?.plan, publish);
  else if (replay) await binding.executor.replay(envelope.commandId, options);
  else await binding.executor.execute(envelope, options);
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
