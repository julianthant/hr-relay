import type { z } from "zod";
import { attemptUnresolved, commandAttemptView } from "../../app/commands/command-outcome.js";
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { IntakeSessionWireSchema } from "../../../models/intake/wire.js";
import { IntakeCommandRequestSchema, type CommandRequest, type CommandResult, type BulkRunCommandOutcome, type DashboardCommandRequest } from "../../../rules/commands/commands.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { DashboardClient } from "../../client/index.js";
import type { CommandExecutor, CommandOutcome, CommandReadbackVerification } from "../../app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import { useDashboardCommandBinding } from "../../state/client-context.js";
import { commandChanged, commandEffect, identityHolds, same } from "./intake-command-effects.js";

export type IntakeRequest = Extract<CommandRequest, { family: "intake" }>;
type IntakeCommandInput = z.input<typeof IntakeCommandRequestSchema>;
export type IntakeCommand = IntakeCommandInput extends infer Request ? Request extends IntakeCommandInput ? Pick<Request, "type"> & (Request extends { payload: infer Payload } ? { readonly payload: Payload } : object) : never : never;
export type CommandProblem =
  | { readonly kind: "rejected"; readonly code: string; readonly message: string }
  | { readonly kind: "confirmation-required"; readonly message: string }
  | { readonly kind: "conflict"; readonly currentVersion: number; readonly message: string }
  | { readonly kind: "transport"; readonly message: string; readonly cause?: unknown };
interface IntakeAttemptEvidence { readonly before: IntakeSessionWire; readonly pendingKey: string; readonly zone: string }
const intakeEvidence = new WeakMap<CommandExecutor, Map<string, IntakeAttemptEvidence>>();

export function intakeFailureMessage(): string {
  return formatErrorCatalogFailure(createErrorCatalogFailure("TASK_UNHANDLED_FAILURE", {})).text;
}

type VerifyBasis = Readonly<{ before: IntakeSessionWire; zone: string }>;

export async function verifyIntakeCommand(client: DashboardClient, { before, zone }: VerifyBasis, request: IntakeRequest, reply: CommandResult): Promise<CommandReadbackVerification> {
  if (reply.state !== "applied" && reply.state !== "already-applied") return { state: "mismatch", evidence: reply };
  const next = IntakeSessionWireSchema.parse(await client.intakeSession(request.target.intakeSessionId));
  const evidence = { session: next, reply };
  if (!identityHolds(request, before, next, reply)) return { state: "mismatch", evidence };
  const changed = commandChanged(request, before, next);
  const version = request.target.expectedVersion + (changed ? 1 : 0);
  if (next.expectedVersion !== version) return { state: next.expectedVersion > version ? "conflict" : "mismatch", evidence };
  if (!same(before.constants, next.constants)) return { state: "mismatch", evidence };
  const effect = await commandEffect(client, { request, before, next, reply, zone, changed });
  return { state: effect ? "matched" : "mismatch", evidence };
}

type CommandView = Readonly<{ client: DashboardClient; sessionId: string; scope: DashboardCommandBinding["scope"] | undefined }>;
type CommandContext = Readonly<{
  active: RefObject<boolean>; current: RefObject<CommandView>; inFlight: RefObject<object | undefined>; view: CommandView;
  binding: DashboardCommandBinding | undefined; client: DashboardClient; adopt: (session: IntakeSessionWire, command: IntakeRequest) => void;
  setPending: Dispatch<SetStateAction<string | null>>; setProblem: Dispatch<SetStateAction<CommandProblem | null>>; setRecoveryId: Dispatch<SetStateAction<string | undefined>>;
}>;

function commandProblem(outcome: Exclude<CommandOutcome, { kind: "confirmed" }>): CommandProblem {
  const view = commandAttemptView(outcome);
  if (view.view === "conflict" && view.currentVersion !== undefined) return { kind: "conflict", currentVersion: view.currentVersion, message: outcome.feedback.text };
  if (view.view === "confirmation-required") return { kind: "confirmation-required", message: outcome.feedback.text };
  if (view.view === "rejected") return { kind: "rejected", code: outcome.feedback.code, message: outcome.feedback.text };
  return { kind: "transport", message: outcome.feedback.text, cause: outcome };
}

function publishOutcome(ctx: CommandContext, binding: DashboardCommandBinding, request: IntakeRequest, outcome: CommandOutcome): void {
  if (!ctx.active.current || ctx.current.current !== ctx.view) return;
  binding.feedback(outcome);
  if (outcome.kind === "confirmed") {
    const readback = outcome.readback;
    if (typeof readback !== "object" || readback === null || !("session" in readback)) throw new Error("Intake confirmation lacks session evidence");
    ctx.adopt(IntakeSessionWireSchema.parse(readback.session), request);
    ctx.setProblem(null); ctx.setRecoveryId(undefined);
    return;
  }
  ctx.setProblem(commandProblem(outcome));
  if (commandAttemptView(outcome).view === "unknown") ctx.setRecoveryId(request.commandId);
}

function observeRecorded(client: DashboardClient, request: IntakeRequest) {
  return async (sent: DashboardCommandRequest) => {
    const record = await client.intakeCommandResult(request.target.intakeSessionId, sent.commandId);
    return record.state === "recorded" && same(record.request, { ...sent, requestedAt: record.request.requestedAt }) ? record.result : undefined;
  };
}

function performIntake(ctx: CommandContext, request: IntakeRequest, basis: IntakeAttemptEvidence, recover: boolean): void {
  const { active, current, inFlight, view, binding, client } = ctx;
  if (!active.current || current.current !== view) return;
  if (binding === undefined || binding.scope.client !== client) {
    ctx.setProblem({ kind: "transport", message: intakeFailureMessage() });
    return;
  }
  if (inFlight.current === view) return;
  inFlight.current = view;
  const publish = (outcome: CommandOutcome) => publishOutcome(ctx, binding, request, outcome);
  ctx.setPending(basis.pendingKey); ctx.setProblem(null);
  const options = { scope: binding.scope, readback: async (sent: DashboardCommandRequest, reply: CommandResult | BulkRunCommandOutcome) => {
    if (sent.family !== "intake" || "outcome" in reply) return { state: "mismatch" as const, evidence: sent };
    return verifyIntakeCommand(client, basis, sent, reply);
  }, publish };
  void (recover ? binding.executor.check(request.commandId, { ...options, observe: observeRecorded(client, request) }) : binding.executor.execute(request, options)).finally(() => {
    if (active.current && current.current === view) { inFlight.current = undefined; ctx.setPending(null); }
  });
}

function rememberBasis(executor: CommandExecutor, commandId: string, basis: IntakeAttemptEvidence): void {
  let evidence = intakeEvidence.get(executor);
  if (evidence === undefined) { evidence = new Map(); intakeEvidence.set(executor, evidence); }
  evidence.set(commandId, basis);
}

type IssueState = Readonly<{ pending: string | null; blocked: boolean; sessionId: string; perform: (request: IntakeRequest, basis: IntakeAttemptEvidence, recover: boolean) => void }>;

function issueIntake(ctx: CommandContext, state: IssueState, session: IntakeSessionWire, input: Readonly<{ command: IntakeCommand; pendingKey: string }>): void {
  const { binding, client, view } = ctx;
  if (!ctx.active.current || ctx.current.current !== view) return;
  if (ctx.inFlight.current === view || state.pending !== null || state.blocked) return;
  if (binding === undefined || binding.scope.client !== client || session.intakeSessionId !== state.sessionId) {
    ctx.setProblem({ kind: "transport", message: intakeFailureMessage() }); return;
  }
  const parsed = IntakeCommandRequestSchema.safeParse({ commandId: crypto.randomUUID(), requestedAt: binding.authority.now(),
    requestedBy: binding.scope.actorId, source: "dashboard", family: "intake", target: { intakeSessionId: state.sessionId, expectedVersion: session.expectedVersion }, ...input.command });
  if (!parsed.success) { ctx.setProblem({ kind: "transport", message: intakeFailureMessage(), cause: parsed.error }); return; }
  const basis = { before: session, pendingKey: input.pendingKey, zone: binding.authority.epoch.bootstrap.serverClock.zone };
  rememberBasis(binding.executor, parsed.data.commandId, basis);
  state.perform(parsed.data, basis, false);
}

function retryIntake(ctx: CommandContext, id: string | undefined, perform: IssueState["perform"]): void {
  const { binding } = ctx;
  if (!ctx.active.current || ctx.current.current !== ctx.view) return;
  const attempt = binding?.executor.retainedAttempts().find(entry => entry.request.commandId === id);
  const basis = id === undefined || binding === undefined ? undefined : intakeEvidence.get(binding.executor)?.get(id);
  if (attempt === undefined || basis === undefined || !("family" in attempt.request) || attempt.request.family !== "intake") {
    ctx.setProblem({ kind: "transport", message: intakeFailureMessage() }); return;
  }
  perform(attempt.request, basis, true);
}

function retainedIntake(binding: DashboardCommandBinding | undefined, sessionId: string) {
  return binding?.executor.retainedAttempts().find(attempt => "family" in attempt.request && attempt.request.family === "intake" && attempt.request.target.intakeSessionId === sessionId && attemptUnresolved(attempt));
}

export function useIntakeCommands(client: DashboardClient, sessionId: string, adopt: (session: IntakeSessionWire, command: IntakeRequest) => void) {
  const binding = useDashboardCommandBinding();
  const [pending, setPending] = useState<string | null>(null);
  const [problem, setProblem] = useState<CommandProblem | null>(null);
  const [recoveryId, setRecoveryId] = useState<string | undefined>(undefined);
  const view = useMemo(() => Object.freeze({ client, sessionId, scope: binding?.scope }), [client, sessionId, binding?.scope]);
  const current = useRef<CommandView>(view);
  current.current = view;
  const active = useRef(false);
  const inFlight = useRef<object | undefined>(undefined);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const retained = retainedIntake(binding, sessionId);
  const retainedId = useRef(retained?.request.commandId);
  retainedId.current = retained?.request.commandId;
  useEffect(() => {
    inFlight.current = undefined;
    setPending(null);
    setRecoveryId(retainedId.current);
  }, [view]);
  const ctx = useMemo<CommandContext>(() => ({ active, current, inFlight, view, binding, client, adopt, setPending, setProblem, setRecoveryId }), [view, binding, client, adopt]);
  const perform = useCallback((request: IntakeRequest, basis: IntakeAttemptEvidence, recover: boolean) => performIntake(ctx, request, basis, recover), [ctx]);
  const issue = useCallback((session: IntakeSessionWire, command: IntakeCommand, pendingKey: string) => issueIntake(ctx,
    { pending, blocked: retained !== undefined || recoveryId !== undefined, sessionId, perform }, session, { command, pendingKey }),
  [ctx, pending, perform, recoveryId, retained, sessionId]);
  const recovery = recoveryId === undefined && retained === undefined ? null : { retry: () => retryIntake(ctx, recoveryId ?? retained?.request.commandId, perform) };
  return { issue, pending, problem, setProblem, recovery, busy: pending !== null || recovery !== null, commandView: view };
}
