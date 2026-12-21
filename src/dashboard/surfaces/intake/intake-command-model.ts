import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { z } from "zod";
import { sameAuthority, sameScope } from "../../app/commands/command-attempt.js";
import { commandAttemptView } from "../../app/commands/command-outcome.js";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../models/intake/wire.js";
import { IntakeCommandRequestSchema, type CommandRequest, type CommandResult, type BulkRunCommandOutcome, type DashboardCommandRequest } from "../../../rules/commands/commands.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { DashboardClient } from "../../client/index.js";
import type { CommandOutcome, RetainedCommandAttempt } from "../../app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import { useDashboardCommandBinding } from "../../state/client-context-model.js";
import { verifyIntakeCommand } from "./intake-command-effects.js";
import {
  earlierIntakeConfirmation, intakeBasis, keepIntakeConfirmation, matchesIntakeView, observeIntakeReceipt, observeIntakeSettlement, openIntakeAttempt,
  rememberIntakeBasis, retainedIntake, takeIntakeConfirmation, type IntakeAttemptEvidence, type IntakeAttemptView, type IntakeConfirmation, type IntakeReceipt,
} from "./intake-receipt.js";
import { intakeCommandProblem, type CommandProblem } from "./intake-model.js";
export { verifyIntakeCommand, matchesIntakeView, type IntakeConfirmation };
export type IntakeRequest = Extract<CommandRequest, { family: "intake" }>;
type IntakeCommandInput = z.input<typeof IntakeCommandRequestSchema>;
type IntakeCommandFor<Request extends IntakeCommandInput> = Request extends IntakeCommandInput
  ? Pick<Request, "type"> & (Request extends { payload: infer Payload } ? { readonly payload: Payload } : object) : never;
export type IntakeCommand = IntakeCommandFor<IntakeCommandInput>;
export const intakeFailureMessage = () => formatErrorCatalogFailure(createErrorCatalogFailure("TASK_UNHANDLED_FAILURE", {})).text;
type AdoptSession = (session: IntakeSessionWire, command: IntakeRequest | undefined, settlement: Readonly<{ keepRead: boolean; version: number }>) => void;
const checkScopes = new WeakMap<IntakeAttemptEvidence, DashboardCommandBinding["scope"]>();
function intakeCheckScope(executor: IntakeAttemptView["executor"], id: string | undefined) {
  const basis = id === undefined ? undefined : intakeBasis(executor, id);
  return basis === undefined ? undefined : checkScopes.get(basis);
}
function openCommandView(view: IntakeAttemptView) {
  const opened = openIntakeAttempt(view);
  return Object.freeze({ ...opened, openedCheckScope: intakeCheckScope(view.executor, opened.openedAttempt) });
}
type CommandContext = Readonly<{
  live: () => boolean;
  inFlight: RefObject<object | undefined>;
  view: IntakeAttemptView & { readonly openedCheckScope: DashboardCommandBinding["scope"] | undefined };
  binding: DashboardCommandBinding | undefined;
  adopt: AdoptSession;
  setPending: Dispatch<SetStateAction<string | null>>;
  setProblem: Dispatch<SetStateAction<CommandProblem | null>>;
  setConfirmation: (confirmation: IntakeConfirmation | null) => void;
}>;
const unsentProblem = () => ({ kind: "not-sent" as const, message: intakeFailureMessage() });
function publishOutcome(
  { live, adopt, setProblem, setConfirmation }: CommandContext,
  request: IntakeRequest | undefined,
  outcome: CommandOutcome,
  settlement: Readonly<{ keepRead: boolean; receipt?: IntakeReceipt | undefined; confirmation?: IntakeConfirmation | null }>,
): void {
  if (!live()) return;
  if (outcome.kind === "confirmed") {
    const { readback } = outcome;
    if (typeof readback !== "object" || readback === null || !("session" in readback)) throw new Error("Intake confirmation lacks session evidence");
    const session = IntakeSessionWireSchema.parse(readback.session);
    const version = settlement.receipt?.appliedVersion ?? settlement.receipt?.noOpVersion ?? session.expectedVersion;
    adopt(session, settlement.confirmation ? undefined : request, { keepRead: settlement.keepRead, version });
    if (!settlement.keepRead) setConfirmation(settlement.confirmation ?? null);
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
  const { live, inFlight, view, binding, setPending, setProblem, setConfirmation } = ctx;
  if (!live()) return;
  if (binding === undefined || binding.scope.client !== view.client) {
    setProblem(unsentProblem());
    return;
  }
  if (inFlight.current === view) return;
  inFlight.current = view;
  setPending(basis.pendingKey);
  setConfirmation(null);
  if (!recover) setProblem(null);
  const { executor, scope } = binding;
  let receipt: IntakeReceipt | undefined;
  const options = {
    scope,
    readback: async (sent: DashboardCommandRequest, reply: CommandResult | BulkRunCommandOutcome) => {
      if (sent.family !== "intake" || "outcome" in reply) return { state: "mismatch" as const, evidence: sent };
      return verifyIntakeCommand(view.client, { ...basis, receipt }, sent, reply);
    },
    publish: (outcome: CommandOutcome) => {
      const confirmation = outcome.kind === "confirmed" ? earlierIntakeConfirmation(outcome.readback) : null;
      if (confirmation !== null && (recover || !live())) keepIntakeConfirmation(executor, scope, request, confirmation);
      if (!live()) return;
      if (recover && !canPublishCheck(ctx, outcome)) return;
      binding.feedback(outcome);
      publishOutcome(ctx, request, outcome, { keepRead: recover, receipt, confirmation });
    },
  };
  const observe = observeIntakeReceipt(view.client, request, found => { receipt = found; });
  if (recover) checkScopes.set(basis, scope);
  const attempt = recover ? executor.check(request.commandId, { ...options, observe }) : executor.execute(request, options);
  void attempt.finally(() => {
    if (!live()) return;
    inFlight.current = undefined;
    setPending(null);
  });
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
  if (!parsed.success) return setProblem({ ...unsentProblem(), cause: parsed.error });
  const basis = { before: session, pendingKey, zone: authority.epoch.bootstrap.serverClock.zone };
  rememberIntakeBasis(executor, parsed.data.commandId, basis);
  performIntake(ctx, parsed.data, basis, false);
}

function retryIntake(ctx: CommandContext, id: string): void {
  const { view } = ctx;
  const attempt = retainedIntake(view);
  const request = attempt?.request;
  if (attempt?.state !== "settled" || request?.commandId !== id || !("family" in request) || request.family !== "intake") return;
  const basis = intakeBasis(view.executor, id);
  if (basis !== undefined) performIntake(ctx, request, basis, true);
}
function settleObservedIntake(ctx: CommandContext, attempt: RetainedCommandAttempt | undefined, refresh: () => void): void {
  if (attempt?.outcome === undefined) return refresh();
  const { outcome, scope } = attempt;
  const { openedCheckScope: checkScope } = ctx.view;
  if (!matchesIntakeView(attempt, ctx.view)) return refresh();
  if (sameScope(ctx.view.scope, checkScope ?? scope)) return publishOutcome(ctx, undefined, outcome, { keepRead: true });
  if (sameAuthority(ctx.view.scope, scope) && outcome.kind !== "confirmed") {
    ctx.setProblem(intakeCommandProblem(outcome));
  }
  if (checkScope === undefined) refresh();
}

export function useIntakeCommands(client: DashboardClient, sessionId: string, adopt: AdoptSession, refresh: () => void) {
  const binding = useDashboardCommandBinding();
  const [pending, setPending] = useState<string | null>(null);
  const [problem, setProblem] = useState<CommandProblem | null>(null);
  const [publication, setPublication] = useState<{ view: IntakeAttemptView; confirmation: IntakeConfirmation | null }>();
  const [observed, setObserved] = useState<IntakeAttemptView>();
  const { scope, executor } = binding ?? {};
  const view = useMemo(() => openCommandView({ client, sessionId, scope, executor }), [client, sessionId, scope, executor]);
  const current = useRef(view);
  current.current = view;
  const active = useRef(false);
  const inFlight = useRef<object | undefined>(undefined);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const ctx = useMemo<CommandContext>(() => ({
    live: () => active.current && current.current === view,
    inFlight, view, binding, adopt, setPending, setProblem,
    setConfirmation: confirmation => setPublication({ view, confirmation }),
  }), [view, binding, adopt]);
  const acceptRetained = useEffectEvent((attempt: RetainedCommandAttempt | undefined) => settleObservedIntake(ctx, attempt, refresh));
  useEffect(() => {
    inFlight.current = undefined;
    setPending(null);
    setProblem(null);
    setPublication(previous => previous?.view === view ? previous : undefined);
    if (view.openedAttempt === undefined) return;
    inFlight.current = view;
    return observeIntakeSettlement(view.executor, view.openedAttempt, attempt => {
      if (!active.current || current.current !== view) return;
      inFlight.current = undefined;
      acceptRetained(attempt);
      setObserved(view);
    });
  }, [view]);
  const retained = scope?.client === client ? retainedIntake(view) : undefined;
  const busy = pending !== null || retained !== undefined || (view.openedAttempt !== undefined && observed !== view);
  const issue = useCallback((session: IntakeSessionWire, command: IntakeCommand, pendingKey: string) =>
    issueIntake(ctx, session, command, pendingKey), [ctx]);
  const recovery = retained === undefined ? null : { waiting: retained.state === "pending", retry: () => retryIntake(ctx, retained.request.commandId) };
  const clearConfirmation = useCallback(() => setPublication(undefined), []);
  useEffect(() => { if (problem !== null) clearConfirmation(); }, [problem, clearConfirmation]);
  const publishConfirmation = useCallback(() => {
    if (!active.current || current.current !== view) return;
    const next = takeIntakeConfirmation(view);
    if (next !== null) setPublication({ view, confirmation: next });
  }, [view]);
  return { issue, pending, problem, setProblem, confirmation: problem === null && publication?.view === view ? publication.confirmation : null, publishConfirmation, clearConfirmation, recovery, busy, commandView: view };
}
