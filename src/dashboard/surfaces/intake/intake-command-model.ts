import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { z } from "zod";
import { sameAuthority, sameScope } from "../../app/commands/command-attempt.js";
import { attemptUnresolved, commandAttemptView } from "../../app/commands/command-outcome.js";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../models/intake/wire.js";
import { IntakeCommandRequestSchema, type CommandRequest, type CommandResult, type BulkRunCommandOutcome, type DashboardCommandRequest } from "../../../rules/commands/commands.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { DashboardClient } from "../../client/index.js";
import type { CommandExecutor, CommandOutcome, RetainedCommandAttempt } from "../../app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import { useDashboardCommandBinding } from "../../state/client-context-model.js";
import { verifyIntakeCommand } from "./intake-command-effects.js";
import { observeIntakeReceipt, observeIntakeSettlement, type IntakeReceipt } from "./intake-receipt.js";
import { intakeCommandProblem, type CommandProblem } from "./intake-model.js";

export { verifyIntakeCommand };
export type IntakeRequest = Extract<CommandRequest, { family: "intake" }>;
type IntakeCommandInput = z.input<typeof IntakeCommandRequestSchema>;
export type IntakeCommand = IntakeCommandInput extends infer Request ? Request extends IntakeCommandInput ? Pick<Request, "type"> & (Request extends { payload: infer Payload } ? { readonly payload: Payload } : object) : never : never;
interface IntakeAttemptEvidence { readonly before: IntakeSessionWire; readonly pendingKey: string; readonly zone: string; checkScope?: DashboardCommandBinding["scope"] }
const intakeEvidence = new WeakMap<CommandExecutor, Map<string, IntakeAttemptEvidence>>();
export const intakeCheckScope = (executor: CommandExecutor | undefined, id: string | undefined) =>
  executor === undefined || id === undefined ? undefined : intakeEvidence.get(executor)?.get(id)?.checkScope;
export const intakeFailureMessage = () => formatErrorCatalogFailure(createErrorCatalogFailure("TASK_UNHANDLED_FAILURE", {})).text;

type CommandView = Readonly<{ client: DashboardClient; sessionId: string; scope: DashboardCommandBinding["scope"] | undefined;
  executor: CommandExecutor | undefined; openedCheckScope?: DashboardCommandBinding["scope"] | undefined }>;
type AdoptSession = (session: IntakeSessionWire, command?: IntakeRequest) => void;
type CommandContext = Readonly<{
  live: () => boolean;
  inFlight: RefObject<object | undefined>;
  view: CommandView;
  binding: DashboardCommandBinding | undefined;
  adopt: AdoptSession;
  setPending: Dispatch<SetStateAction<string | null>>;
  setProblem: Dispatch<SetStateAction<CommandProblem | null>>;
}>;
const unsentProblem = () => ({ kind: "not-sent" as const, message: intakeFailureMessage() });
function publishOutcome(
  { live, adopt, setProblem }: CommandContext, request: IntakeRequest | undefined,
  outcome: CommandOutcome, receipt?: IntakeReceipt,
): void {
  if (!live()) return;
  if (outcome.kind === "confirmed") {
    const { readback } = outcome;
    if (typeof readback !== "object" || readback === null || !("session" in readback)) throw new Error("Intake confirmation lacks session evidence");
    const session = IntakeSessionWireSchema.parse(readback.session);
    const settledVersion = receipt?.appliedVersion ?? receipt?.noOpVersion;
    adopt(session, settledVersion !== undefined && settledVersion < session.expectedVersion ? undefined : request);
    setProblem(null);
    return;
  }
  setProblem(intakeCommandProblem(outcome));
}

function canPublishCheck({ setProblem }: CommandContext, outcome: CommandOutcome): boolean {
  if (outcome.kind === "refused" && outcome.reason === "scope-replaced") {
    setProblem({ kind: "unverified", message: outcome.feedback.text, checkBlocked: true });
    return false;
  }
  const { view } = commandAttemptView(outcome);
  return view !== "call-refused" && view !== "not-sent";
}

function performIntake(ctx: CommandContext, request: IntakeRequest, basis: IntakeAttemptEvidence, recover: boolean): void {
  const { live, inFlight, view, binding, setPending, setProblem } = ctx;
  const { client } = view;
  if (!live()) return;
  if (binding === undefined || binding.scope.client !== client) {
    setProblem(unsentProblem());
    return;
  }
  if (inFlight.current === view) return;
  inFlight.current = view;
  setPending(basis.pendingKey);
  if (!recover) setProblem(null);
  const { executor, scope } = binding;
  let receipt: IntakeReceipt | undefined;
  const options = {
    scope,
    readback: async (sent: DashboardCommandRequest, reply: CommandResult | BulkRunCommandOutcome) => {
      if (sent.family !== "intake" || "outcome" in reply) return { state: "mismatch" as const, evidence: sent };
      return verifyIntakeCommand(client, { ...basis, receipt }, sent, reply);
    },
    publish: (outcome: CommandOutcome) => {
      if (!live()) return;
      if (recover && !canPublishCheck(ctx, outcome)) return;
      binding.feedback(outcome);
      publishOutcome(ctx, request, outcome, receipt);
    },
  };
  const observe = observeIntakeReceipt(client, request, found => { receipt = found; });
  if (recover) basis.checkScope = scope;
  const attempt = recover ? executor.check(request.commandId, { ...options, observe }) : executor.execute(request, options);
  void attempt.finally(() => {
    if (!live()) return;
    inFlight.current = undefined;
    setPending(null);
  });
}

function rememberBasis(executor: CommandExecutor, commandId: string, basis: IntakeAttemptEvidence): void {
  const evidence = intakeEvidence.get(executor) ?? new Map<string, IntakeAttemptEvidence>();
  intakeEvidence.set(executor, evidence.set(commandId, basis));
}

function issueIntake(ctx: CommandContext, session: IntakeSessionWire, command: IntakeCommand, pendingKey: string): void {
  const { live, inFlight, view, binding, setProblem } = ctx;
  if (!live() || inFlight.current === view || retainedIntake(view) !== undefined) return;
  const { intakeSessionId, expectedVersion } = session;
  if (binding === undefined || binding.scope.client !== view.client || intakeSessionId !== view.sessionId) {
    setProblem(unsentProblem());
    return;
  }
  const { authority, executor, scope } = binding;
  const parsed = IntakeCommandRequestSchema.safeParse({
    commandId: crypto.randomUUID(), requestedAt: authority.now(), requestedBy: scope.actorId, source: "dashboard", family: "intake",
    target: { intakeSessionId, expectedVersion }, ...command,
  });
  if (!parsed.success) {
    setProblem({ ...unsentProblem(), cause: parsed.error });
    return;
  }
  const basis = { before: session, pendingKey, zone: authority.epoch.bootstrap.serverClock.zone };
  rememberBasis(executor, parsed.data.commandId, basis);
  performIntake(ctx, parsed.data, basis, false);
}

function retryIntake(ctx: CommandContext, id: string): void {
  const { view } = ctx;
  const attempt = retainedIntake(view);
  const request = attempt?.request;
  if (attempt?.state !== "settled" || request?.commandId !== id || !("family" in request) || request.family !== "intake") return;
  const basis = view.executor === undefined ? undefined : intakeEvidence.get(view.executor)?.get(id);
  if (basis !== undefined) performIntake(ctx, request, basis, true);
}

function retainedIntake({ client, executor, sessionId }: CommandView) {
  return executor?.retainedAttempts().find(attempt => "family" in attempt.request && attempt.request.family === "intake"
    && attempt.scope.client === client && attempt.request.target.intakeSessionId === sessionId && attemptUnresolved(attempt));
}

function settleObservedIntake(ctx: CommandContext, attempt: RetainedCommandAttempt | undefined, refresh: () => void): void {
  if (attempt?.outcome === undefined) return refresh();
  const { outcome, scope } = attempt;
  const checkScope = outcome.kind === "confirmed" ? ctx.view.openedCheckScope : undefined;
  if (sameScope(ctx.view.scope, checkScope ?? scope)) return publishOutcome(ctx, undefined, outcome);
  if (sameAuthority(ctx.view.scope, scope) && outcome.kind !== "confirmed") {
    ctx.setProblem(intakeCommandProblem(outcome));
  }
  refresh();
}

export function useIntakeCommands(client: DashboardClient, sessionId: string, adopt: AdoptSession, refresh: () => void) {
  const binding = useDashboardCommandBinding();
  const [pending, setPending] = useState<string | null>(null);
  const [problem, setProblem] = useState<CommandProblem | null>(null);
  const [observed, setObserved] = useState<CommandView>();
  const scope = binding?.scope;
  const executor = binding?.executor;
  const view = useMemo(() => {
    const owner = { client, sessionId, scope, executor };
    const attempt = retainedIntake(owner);
    const openedAttempt = attempt?.state === "pending" ? attempt.request.commandId : undefined;
    return Object.freeze({ ...owner, openedAttempt, openedCheckScope: intakeCheckScope(executor, openedAttempt) });
  }, [client, sessionId, scope, executor]);
  const current = useRef<CommandView>(view);
  current.current = view;
  const active = useRef(false);
  const inFlight = useRef<object | undefined>(undefined);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const ctx = useMemo<CommandContext>(() => ({
    live: () => active.current && current.current === view,
    inFlight, view, binding, adopt, setPending, setProblem,
  }), [view, binding, adopt]);
  const acceptRetained = useEffectEvent((attempt: RetainedCommandAttempt | undefined) => settleObservedIntake(ctx, attempt, refresh));
  useEffect(() => {
    inFlight.current = undefined;
    setPending(null);
    setProblem(null);
    if (view.openedAttempt === undefined) return;
    inFlight.current = view;
    return observeIntakeSettlement(view.executor, view.openedAttempt, attempt => {
      if (current.current !== view) return;
      inFlight.current = undefined;
      acceptRetained(attempt);
      setObserved(view);
    });
  }, [view]);
  const retained = scope?.client === client ? retainedIntake(view) : undefined;
  const busy = pending !== null || retained !== undefined || (view.openedAttempt !== undefined && observed !== view);
  const issue = useCallback((session: IntakeSessionWire, command: IntakeCommand, pendingKey: string) => {
    issueIntake(ctx, session, command, pendingKey);
  }, [ctx]);
  const recovery = retained === undefined ? null : { waiting: retained.state === "pending", retry: () => retryIntake(ctx, retained.request.commandId) };
  return { issue, pending, problem, setProblem, recovery, busy, commandView: view };
}
