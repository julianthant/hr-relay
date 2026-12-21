import { createErrorCatalogFailure,formatErrorCatalogFailure,type ErrorCatalogMessage } from "../../../models/failures/error-catalog.js";
import { bulkChildEffect,commandResultEffect,type BulkChildClass,type CommandEffect } from "../../../rules/commands/command-lifecycle.js";
import type { CommandResult } from "../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { DashboardClientError } from "../../client/errors.js";
import type { CommandExecutionReply,CommandOutcome,RetainedCommandAttempt,RetainedCommandRequest } from "./command-executor.js";

type RefusedOutcome = Extract<CommandOutcome, { kind: "refused" }>;
export type CommandAttemptView =
  | { readonly view: "pending" }
  | { readonly view: "landed"; readonly replayed: boolean; readonly children?: readonly CommandAttemptView[] }
  | { readonly view: "superseded"; readonly feedback: ErrorCatalogMessage }
  | { readonly view: "unknown"; readonly feedback: ErrorCatalogMessage }
  | { readonly view: "conflict"; readonly feedback: ErrorCatalogMessage; readonly currentVersion?: number }
  | { readonly view: "confirmation-required"; readonly feedback: ErrorCatalogMessage; readonly warningDigest: string }
  | { readonly view: "rejected"; readonly feedback: ErrorCatalogMessage; readonly code: string }
  | { readonly view: "call-refused"; readonly feedback: ErrorCatalogMessage; readonly reason?: NonNullable<RefusedOutcome["reason"]> | "before-effect" }
  | { readonly view: "not-sent"; readonly feedback: ErrorCatalogMessage }
  | { readonly view: "bulk"; readonly effect: "landed" | "none" | "mixed"; readonly kind: "conflict" | "refused"; readonly feedback: ErrorCatalogMessage;
      readonly children: readonly CommandAttemptView[]; readonly classes: readonly (BulkChildClass | "not-attempted")[] };

export class CommandOutcomeInvalidError extends Error {
  constructor(readonly commandId: string, readonly problem: "vector-without-children" | "child-without-reply" | "effect-contradicts-reply" | "check-contradicts-reply") {
    super(`command-outcome-invalid: ${problem} for command ${commandId}`);
    this.name = "CommandOutcomeInvalidError";
  }
}
const UNKNOWN_OUTCOME_TEXT = "Not confirmed yet.";
function feedback(code: "COMMAND_OUTCOME_UNCERTAIN" | "COMMAND_RESULT_IDENTITY_MISMATCH"): ErrorCatalogMessage {
  return { ...formatErrorCatalogFailure(createErrorCatalogFailure(code, {})), text: UNKNOWN_OUTCOME_TEXT };
}
export function uncertainOutcome(commandId: string, cause: unknown, reply?: CommandExecutionReply): CommandOutcome {
  const code = cause instanceof DashboardClientError && cause.code === "COMMAND_RESULT_IDENTITY_MISMATCH"
    ? "COMMAND_RESULT_IDENTITY_MISMATCH" : "COMMAND_OUTCOME_UNCERTAIN";
  return { kind: "uncertain", commandId, feedback: feedback(code), cause, ...(reply === undefined ? {} : { reply }) };
}
type AppliedReply = Extract<CommandResult, { affectedTargets: unknown }>;
export function retainedAppliedIntakeReply(family: RetainedCommandRequest["family"] | undefined, reply: CommandExecutionReply | undefined): AppliedReply | undefined {
  return family === "intake" && reply !== undefined && "affectedTargets" in reply ? reply : undefined;
}
export function checkedAppliedObservation(retained: AppliedReply | undefined, observed: CommandResult): CommandResult {
  if (retained === undefined) return observed;
  const targets = new Set(retained.affectedTargets.map(canonicalJsonStringify));
  if (!("affectedTargets" in observed) || observed.affectedTargets.length !== retained.affectedTargets.length
    || !observed.affectedTargets.every(target => targets.has(canonicalJsonStringify(target)))) {
    throw new CommandOutcomeInvalidError(observed.commandId, "check-contradicts-reply");
  }
  return observed;
}
export function bulkOutcome(
  parent: Readonly<{ commandId: string; reply: CommandExecutionReply; children: readonly CommandOutcome[] }>, refusal: ErrorCatalogMessage,
): CommandOutcome {
  const { children } = parent;
  const first = children.find(child => child.kind === "uncertain") ?? children.find(child => child.kind === "conflict");
  if (first !== undefined) return { ...first, ...parent };
  return children.every(child => child.kind === "confirmed")
    ? { ...parent, kind: "confirmed", readback: children.map(child => child.kind === "confirmed" ? child.readback : undefined) }
    : { ...parent, kind: "refused", feedback: refusal };
}
function replyEffect(outcome: CommandOutcome): CommandEffect {
  const reply = outcome.reply;
  if (reply === undefined) return "none";
  if ("outcome" in reply) return bulkChildEffect(reply.outcome);
  switch (reply.state) {
    case "refused": return "none";
    case "vector": throw new CommandOutcomeInvalidError(outcome.commandId, "vector-without-children");
    default: return commandResultEffect(reply);
  }
}
export function outcomeEffect(outcome: CommandOutcome): CommandEffect | "mixed" {
  if (outcome.kind === "uncertain") return "unknown";
  if (outcome.children !== undefined) {
    const effects = new Set(outcome.children.map(outcomeEffect));
    if (effects.has("unknown")) return "unknown";
    if (effects.size === 1 && effects.has("landed")) return "landed";
    if (effects.size === 1 && effects.has("none")) return "none";
    return "mixed";
  }
  if (outcome.kind === "confirmed") return "landed";
  return replyEffect(outcome);
}
function replayed(reply: CommandExecutionReply | undefined): boolean {
  if (reply === undefined) return false;
  return "outcome" in reply ? reply.outcome === "applied" && reply.replayed : reply.state === "already-applied";
}
function childClass(child: CommandOutcome): BulkChildClass | "not-attempted" {
  if (child.reply !== undefined && "outcome" in child.reply) return child.reply.outcome;
  if (child.kind === "refused" && child.reason === "not-attempted") return "not-attempted";
  throw new CommandOutcomeInvalidError(child.commandId, "child-without-reply");
}
function currentVersion(reply: CommandExecutionReply | undefined): { readonly currentVersion?: number } {
  if (reply === undefined) return {};
  if ("outcome" in reply) return reply.outcome === "conflict" ? { currentVersion: reply.currentVersion } : {};
  return reply.state === "conflict" ? { currentVersion: reply.currentVersion } : {};
}
function rejectionCode(outcome: RefusedOutcome, reply: CommandExecutionReply): string {
  if ("outcome" in reply) return reply.outcome === "refused" ? reply.code : outcome.feedback.code;
  return reply.state === "rejected" || reply.state === "refused" ? reply.code : outcome.feedback.code;
}

function unlandedView(outcome: Exclude<CommandOutcome, { kind: "uncertain" | "confirmed" }>): CommandAttemptView {
  switch (outcome.kind) {
    case "conflict": return { view: "conflict", feedback: outcome.feedback, ...currentVersion(outcome.reply) };
    case "confirmation-required": return { view: "confirmation-required", feedback: outcome.feedback, warningDigest: outcome.warningDigest };
    case "refused": {
      if (outcome.reply !== undefined) return { view: "rejected", feedback: outcome.feedback, code: rejectionCode(outcome, outcome.reply) };
      const reason = outcome.reason ?? (outcome.cause === undefined ? undefined : "before-effect");
      return { view: "call-refused", feedback: outcome.feedback, ...(reason === undefined ? {} : { reason }) };
    }
    case "failed": return { view: "not-sent", feedback: outcome.feedback };
  }
}

function outcomeView(outcome: CommandOutcome): CommandAttemptView {
  if (outcome.kind === "uncertain") return { view: "unknown", feedback: outcome.feedback };
  const effect = outcomeEffect(outcome);
  if (effect === "unknown") return { view: "unknown", feedback: feedback("COMMAND_OUTCOME_UNCERTAIN") };
  if (outcome.kind === "confirmed") return { view: "landed", replayed: replayed(outcome.reply),
    ...(outcome.children === undefined ? {} : { children: outcome.children.map(outcomeView) }) };
  if (outcome.children !== undefined && (outcome.kind === "conflict" || outcome.kind === "refused")) {
    return { view: "bulk", effect, kind: outcome.kind, feedback: outcome.feedback,
      children: outcome.children.map(outcomeView), classes: outcome.children.map(childClass) };
  }
  return effect === "landed" ? { view: "superseded", feedback: outcome.feedback } : unlandedView(outcome);
}

export function commandAttemptView(input: { readonly request: RetainedCommandRequest; readonly state: AttemptPhase; readonly outcome?: CommandOutcome } | CommandOutcome): CommandAttemptView {
  if (!("request" in input)) return outcomeView(input);
  if (input.state === "pending" || input.outcome === undefined) return { view: "pending" };
  return outcomeView(input.outcome);
}

export function attemptUnresolved(attempt: RetainedCommandAttempt): boolean {
  const { view } = commandAttemptView(attempt);
  return view === "pending" || view === "unknown";
}

export type AttemptPhase = "absent" | "pending" | "settled";
export type AttemptEvent =
  | { readonly type: "create" }
  | { readonly type: "dispatch"; readonly origin: "execute" | "replay" }
  | { readonly type: "check"; readonly retained: CommandAttemptView }
  | {
      readonly type: "reply"; readonly via: "dispatch" | "check"; readonly family?: RetainedCommandRequest["family"];
      readonly outcome: CommandOutcome; readonly scopeCurrent: boolean; readonly retainedReply?: AppliedReply | undefined;
    }
  | { readonly type: "resolve"; readonly retained: CommandAttemptView; readonly outcome: CommandOutcome };
export type AttemptSettlement = { readonly phase: "settled"; readonly outcome: CommandOutcome; readonly release: "all" | "settled-children" | "none" };
export type AttemptMove = { readonly phase: "absent" | "pending"; readonly release: "none" } | AttemptSettlement;
export type AttemptStep = AttemptMove | { readonly refused: "locked" | "attempt-unavailable" };

class AttemptTransitionInvalidError extends Error {
  constructor(readonly phase: AttemptPhase, readonly event: AttemptEvent["type"]) {
    super(`attempt-transition-invalid: ${event} from ${phase}`);
    this.name = "AttemptTransitionInvalidError";
  }
}

function dispatchStep(phase: AttemptPhase, origin: "execute" | "replay"): AttemptStep | undefined {
  if (phase === "pending") return { refused: "locked" };
  if (origin === "replay") return phase === "settled" ? { phase: "pending", release: "none" } : { refused: "attempt-unavailable" };
  return phase === "absent" ? { phase: "pending", release: "none" } : undefined;
}

function unknownAttemptRefusal(phase: AttemptPhase, retained: CommandAttemptView): Extract<AttemptStep, { refused: unknown }> | undefined {
  if (phase === "absent") return { refused: "attempt-unavailable" };
  return phase === "pending" || retained.view !== "unknown" ? { refused: "locked" } : undefined;
}
function isIntakeConflict(family: RetainedCommandRequest["family"] | undefined, outcome: CommandOutcome): boolean {
  return family === "intake" && outcome.kind === "conflict" && outcome.reply !== undefined
    && "state" in outcome.reply && outcome.reply.state === "conflict";
}
function replySettlement({ via, family, outcome, scopeCurrent, retainedReply }: Extract<AttemptEvent, { type: "reply" }>): AttemptSettlement {
  if (via === "dispatch") return { phase: "settled", outcome, release: "settled-children" };
  const applied = retainedReply ?? (outcome.kind === "confirmed" || outcome.kind === "uncertain" && outcome.feedback.code !== "COMMAND_READBACK_MISMATCH"
    ? retainedAppliedIntakeReply(family, outcome.reply) : undefined);
  if (!scopeCurrent) return { phase: "settled", outcome: uncertainOutcome(outcome.commandId, "scope-replaced", applied), release: "none" };
  const intakeConflict = isIntakeConflict(family, outcome);
  if (outcome.kind === "confirmed" || intakeConflict || (outcome.kind === "refused" && outcomeEffect(outcome) === "none")) return { phase: "settled", outcome, release: "all" };
  return { phase: "settled", outcome: uncertainOutcome(outcome.commandId, outcome, family === "intake" ? applied : outcome.reply), release: "none" };
}
function attemptStep(phase: AttemptPhase, event: AttemptEvent): AttemptStep | undefined {
  switch (event.type) {
    case "create": return phase === "absent" ? { phase: "absent", release: "none" } : undefined;
    case "dispatch": return dispatchStep(phase, event.origin);
    case "check": return unknownAttemptRefusal(phase, event.retained) ?? { phase: "pending", release: "none" };
    case "reply": return phase === "pending" ? replySettlement(event) : undefined;
    case "resolve": return unknownAttemptRefusal(phase, event.retained) ?? { phase: "settled", outcome: event.outcome, release: "all" };
  }
}

export function attemptTransition(phase: AttemptPhase, event: Extract<AttemptEvent, { type: "create" }>): AttemptMove;
export function attemptTransition(phase: AttemptPhase, event: Extract<AttemptEvent, { type: "reply" }>): AttemptSettlement;
export function attemptTransition(phase: AttemptPhase, event: AttemptEvent): AttemptStep;
export function attemptTransition(phase: AttemptPhase, event: AttemptEvent): AttemptStep {
  const step = attemptStep(phase, event);
  if (step === undefined) throw new AttemptTransitionInvalidError(phase, event.type);
  return step;
}
