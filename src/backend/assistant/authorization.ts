import { CatalogedError } from "../../models/failures/cataloged-error.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AssistantRefusalCode } from "../../models/profiles/assistant-permissions.js";
import { type AssistantCommandAttributionSchema, type CommandRequest, type CommandResult } from "../../rules/commands/commands.js";
import { ASSISTANT_START_ROWS_MAX, AssistantAcceptedTurnSchema, AssistantSessionClaimSchema, assistantSessionAttribution, type AssistantAcceptedTurn, type AssistantApprovalMode,
  type AssistantSessionClaim, type AssistantSessionOutcome } from "../../models/dashboard/assistant.js";
import { parseInputRunText, toRawSubmission } from "../../models/workflow/ingress.js";
import type { RunRecord } from "../../models/run/record.js";
import { JsonValueSchema } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { workflowDryRunSupport, type AnyWorkflowDescriptor } from "../../workflow-kit/workflow.js";
import type { StartPlanService } from "../runs/commands/start-plan-service.js";
import type { RunRecordService } from "../runs/lifecycle/run-record-service.js";
import { requireTrustRun } from "../runs/trust/run-reader.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { Clock } from "../../rules/time/clock.js";

export class AssistantAuthorizationError extends CatalogedError<AssistantRefusalCode> {
  constructor(reason: string, code: AssistantRefusalCode = "ASSISTANT_BINDING_STALE") {
    super(code, { disposition: "refused", retryable: false, wireText: "catalog" }, reason);
    this.name = "AssistantAuthorizationError";
  }
}
const same = (a: unknown, b: unknown): boolean => canonicalJsonStringify(a) === canonicalJsonStringify(b);
export interface AssistantSessionClaims {
  claim(claim: AssistantSessionClaim): boolean;
  settle(actionId: string, outcome: Exclude<AssistantSessionOutcome, { state: "claimed" }>): void;
  byCommand(commandId: string): Readonly<{ claim: AssistantSessionClaim; outcome: AssistantSessionOutcome }> | undefined;
}
export interface AssistantSessionPorts {
  readonly claims: AssistantSessionClaims;
  readonly descriptors: { resolve(workflowId: string): AnyWorkflowDescriptor | undefined };
  served(workflowId: string): boolean;
  readonly plans: Pick<StartPlanService, "prepare" | "plan">;
  readonly runs: Pick<RunRecordService, "read">;
  submit(command: CommandRequest, attribution: z.infer<typeof AssistantCommandAttributionSchema>): Promise<CommandResult>;
  browserMode(): "headless" | "headed";
  readonly fullAccessRevision: () => number | undefined;
  current(): { readonly profileId: string; readonly epoch: number };
  readonly clock: Clock;
  readonly actorId: string;
}
const sessionRefusal = () => new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED");

type SessionOptions = Readonly<{
  approvalMode: AssistantApprovalMode;
  signal: AbortSignal;
  assertCurrent: () => void;
  chainStep?: Readonly<{ id: string; claim(claim: AssistantSessionClaim, admit: () => boolean): boolean }>;
}>;
type SessionStart = SessionOptions & {
  acceptedTurn: AssistantAcceptedTurn;
  request: Readonly<{ workflowId: string; entries: readonly string[] }>;
  fullAccessHeld: () => boolean;
};
type Active = Map<string, () => void>;

function sessionMode(descriptor: AnyWorkflowDescriptor, approvalMode: AssistantApprovalMode) {
  const support = workflowDryRunSupport(descriptor);
  const dryRun = !(support.state === "unsupported" && support.reason === "no-transaction-node");
  if (descriptor.surfaces.inputRun?.assistantOnly === true && dryRun) throw sessionRefusal();
  if (dryRun && (approvalMode !== "full-access" || support.state !== "supported")) throw sessionRefusal();
  return dryRun;
}

function sessionWorkflow(ports: AssistantSessionPorts, { acceptedTurn, request, approvalMode }: SessionStart) {
  const turn = AssistantAcceptedTurnSchema.parse(acceptedTurn), current = ports.current();
  if (turn.profileId !== current.profileId || turn.epoch !== current.epoch) throw new AssistantAuthorizationError("assistant-session-owner-stale", "ASSISTANT_BINDING_STALE");
  if (request.entries.length === 0 || request.entries.length > ASSISTANT_START_ROWS_MAX) throw sessionRefusal();
  const descriptor = ports.descriptors.resolve(request.workflowId);
  if (descriptor === undefined || !ports.served(descriptor.id) || descriptor.workbookReference !== undefined) throw sessionRefusal();
  const dryRun = sessionMode(descriptor, approvalMode);
  return { turn, descriptor, dryRun };
}

function sessionSubmissions(descriptor: AnyWorkflowDescriptor, entries: readonly string[]) {
  const parser = descriptor.surfaces.inputRun?.parser;
  if (!parser) throw sessionRefusal();
  return entries.map(entry => {
    let parsed;
    try { parsed = parseInputRunText(parser, entry); }
    catch (error) {
      if (error instanceof Error && error.constructor === Error) throw sessionRefusal();
      throw error;
    }
    if (parsed.length !== 1 || !parsed[0]) throw sessionRefusal();
    return JsonValueSchema.parse(toRawSubmission(parsed[0]));
  });
}

export function sessionComparison(descriptors: AssistantSessionPorts["descriptors"]) {
  return (request: SessionStart["request"]) => {
    const descriptor = descriptors.resolve(request.workflowId);
    if (!descriptor) return request;
    try { return { workflowId: descriptor.id, submissions: sessionSubmissions(descriptor, request.entries) }; }
    catch (error) {
      if (error instanceof AssistantToolRefusal && error.code === "ASSISTANT_PROPOSAL_REFUSED") return request;
      throw error;
    }
  };
}

function sessionPlan(ports: AssistantSessionPorts, args: SessionStart) {
  const { request, assertCurrent, fullAccessHeld } = args;
  const { turn, descriptor, dryRun } = sessionWorkflow(ports, args);
  const stillAllowed = () => {
    assertCurrent();
    if (dryRun && !fullAccessHeld()) throw sessionRefusal();
  };
  stillAllowed();
  const submissions = sessionSubmissions(descriptor, request.entries);
  const plan = { workflowId: descriptor.id, submissions, dryRun, browserMode: ports.browserMode(), captureBrowserScreenshots: true };
  return { turn, descriptor, dryRun, stillAllowed, submissions, plan };
}

function claimSession(ports: AssistantSessionPorts, prepared: ReturnType<typeof sessionPlan>, args: SessionStart) {
  const { turn, descriptor, dryRun, stillAllowed, submissions, plan } = prepared;
  const { chainStep } = args;
  const approvalMode = args.fullAccessHeld() ? args.approvalMode : "ask";
  stillAllowed();
  const planned = ports.plans.plan(plan);
  if (planned.workflowId !== descriptor.id || planned.dryRun !== dryRun || planned.planned.length !== submissions.length || planned.refused.length > 0
    || planned.rerun !== undefined || planned.omittedSteps !== undefined || planned.planned.some(row => row.supersedeTargets !== undefined)) throw sessionRefusal();
  const claim = AssistantSessionClaimSchema.parse({ actionId: randomUUID(), acceptedTurn: turn, approvalMode, dryRun, contractFingerprint: descriptor.contractFingerprint,
    requestDigest: sha256Hex(canonicalJsonStringify({ workflowId: descriptor.id, submissions, dryRun,
      ...(chainStep === undefined ? {} : { chainStepId: chainStep.id }) })), claimedAt: ports.clock.now().toISOString(),
    command: { commandId: randomUUID(), requestedAt: ports.clock.now().toISOString(), requestedBy: ports.actorId, source: "assistant", family: "start", type: "start-run",
      target: { workflowId: descriptor.id, startPlanId: planned.startPlanId, expectedVersion: planned.expectedVersion }, payload: planned.fingerprints } });
  stillAllowed();
  const admit = () => ports.claims.claim(claim);
  if (!(chainStep === undefined ? admit() : chainStep.claim(claim, admit))) throw sessionRefusal();
  return claim;
}

async function startSession(ports: AssistantSessionPorts, active: Active, args: SessionStart): Promise<readonly RunRecord[]> {
  const prepared = sessionPlan(ports, args);
  const { plan, stillAllowed, submissions } = prepared;
  const { signal, chainStep } = args;
  await ports.plans.prepare?.(plan, signal);
  const claim = claimSession(ports, prepared, args);
  const { commandId } = claim.command;
  active.set(commandId, stillAllowed);
  let result: CommandResult;
  try { result = await ports.submit(claim.command, assistantSessionAttribution(claim)); }
  catch (error) {
    ports.claims.settle(claim.actionId, { state: "unknown" });
    if (chainStep !== undefined) throw new AssistantAuthorizationError("assistant-session-settlement-unproved", "ASSISTANT_UNKNOWN_NOT_REPLAYABLE");
    throw error;
  }
  finally { active.delete(commandId); }
  if (result.state === "pending") {
    ports.claims.settle(claim.actionId, { state: "unknown" });
    throw new AssistantAuthorizationError("assistant-session-settlement-unproved", "ASSISTANT_UNKNOWN_NOT_REPLAYABLE");
  }
  const runIds = result.state === "applied" ? result.affectedTargets.flatMap(target => target.family === "run" ? [target.runId] : []) : [];
  if (runIds.length !== submissions.length) {
    ports.claims.settle(claim.actionId, { state: "refused", code: "ASSISTANT_PROPOSAL_REFUSED" });
    throw sessionRefusal();
  }
  ports.claims.settle(claim.actionId, { state: "started", runIds });
  return runIds.map(runId => requireTrustRun(ports.runs, runId));
}

function fullAccessGrant({ fullAccessRevision }: AssistantSessionPorts): () => boolean {
  let granted = fullAccessRevision();
  return () => {
    const current = fullAccessRevision();
    granted = granted === undefined || current === undefined || current - granted > 1 ? undefined : current;
    return granted !== undefined;
  };
}

function turnSessions(ports: AssistantSessionPorts, active: Active, approvalMode: AssistantApprovalMode) {
  const fullAccessHeld = approvalMode === "full-access" ? fullAccessGrant(ports) : () => false;
  return Object.freeze({
    fullAccessHeld,
    compare: sessionComparison(ports.descriptors),
    start: (acceptedTurn: AssistantAcceptedTurn, request: SessionStart["request"], options: SessionOptions) =>
      startSession(ports, active, { ...options, acceptedTurn, request, fullAccessHeld }),
  });
}

export function createAssistantSessionAuthorization(ports: AssistantSessionPorts) {
  const active: Active = new Map();
  return Object.freeze({
    forTurn: (approvalMode: AssistantApprovalMode) => turnSessions(ports, active, approvalMode),
    start: (acceptedTurn: AssistantAcceptedTurn, request: SessionStart["request"], options: SessionOptions) =>
      turnSessions(ports, active, options.approvalMode).start(acceptedTurn, request, options),
    assertEffect(commandId: string, command?: CommandRequest): void {
      const entry = ports.claims.byCommand(commandId);
      if (entry === undefined) return;
      const current = ports.current();
      if (command !== undefined && !same(entry.claim.command, command)) throw new AssistantAuthorizationError("assistant-command-binding-mismatch", "ASSISTANT_PROPOSAL_MISMATCH");
      const stillAllowed = active.get(commandId);
      if (stillAllowed === undefined || entry.outcome.state !== "claimed") throw new AssistantAuthorizationError("assistant-effect-custody-unproved", "ASSISTANT_UNKNOWN_NOT_REPLAYABLE");
      if (entry.claim.acceptedTurn.profileId !== current.profileId || entry.claim.acceptedTurn.epoch !== current.epoch) throw new AssistantAuthorizationError("assistant-effect-not-authorized");
      stillAllowed();
    },
  });
}
