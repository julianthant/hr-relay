import type { ErrorCatalogMessage } from "../../../models/failures/error-catalog.js";
import type { RunDetailWire } from "../../../models/dashboard/run-detail.js";
import { allBulkChildrenRefusedAsSamples } from "../../../rules/commands/command-lifecycle.js";
import { BulkRunCommandRequestSchema,DashboardCommandRequestSchema,type BulkRunCommandOutcome,type BulkRunCommandRequest,type BulkRunCommandResponse,type DashboardCommandRequest,type CommandResult } from "../../../rules/commands/commands.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { checkedBulkCommandResult,checkedCommandResult,type SharedCommands } from "../../client/commands/shared-commands.js";
import { AttemptReservations,draftAttempt,enter,resolveAttempt,retainedAttempt,sameAuthority,sameScope,type Attempt,type RetainedCommandAttempt,type RetainedCommandRequest } from "./command-attempt.js";
import { commandsOf,lockKey } from "./command-lock.js";
import { attemptTransition,bulkOutcome,commandAttemptView,uncertainOutcome } from "./command-outcome.js";
import { commandFeedback,refusalFeedback,staleWorkerRefusal,unlandedOutcome } from "./command-reply.js";
import { beforeEffectRefusal } from "./command-result.js";
import type { EditableSettingsWire } from "../../../models/dashboard/settings-editor.js";
import { cancelledSaveSettlementFor } from "./parked-write-effect.js";
import { protectedResolution } from "./protected-settings-owner.js";

export type { RetainedCommandAttempt, RetainedCommandRequest } from "./command-attempt.js";
export interface CommandExecutionScope {
  readonly settingsOwner?: Readonly<{ profileId: string; epoch: number; descriptorHash: string }> | undefined;
  readonly actorId: string;
  readonly client: SharedCommands;
  readonly authority: object;
  readonly dayRequest: object;
  readonly readOnlyReason?: string;
}
export type CommandExecutionReply = CommandResult | BulkRunCommandResponse | BulkRunCommandOutcome;
export type CommandReadbackVerification =
  | { readonly state: "matched"; readonly evidence: unknown }
  | { readonly state: "mismatch"; readonly evidence: unknown }
  | { readonly state: "conflict"; readonly evidence: unknown };

type OutcomeData = Readonly<{
  commandId: string;
  reply?: CommandExecutionReply;
  cause?: unknown;
  children?: readonly CommandOutcome[];
}>;
export type CommandOutcome = OutcomeData & (
  | { readonly kind: "confirmed"; readonly readback: unknown }
  | { readonly kind: "refused"; readonly feedback: ErrorCatalogMessage; readonly reason?: "locked" | "identity-reused" | "scope-replaced" | "actor-mismatch" | "attempt-unavailable" | "not-attempted" }
  | { readonly kind: "conflict"; readonly feedback: ErrorCatalogMessage; readonly readback?: unknown }
  | { readonly kind: "confirmation-required"; readonly feedback: ErrorCatalogMessage; readonly warningDigest: string }
  | { readonly kind: "uncertain"; readonly feedback: ErrorCatalogMessage }
  | { readonly kind: "failed"; readonly feedback: ErrorCatalogMessage }
);
export interface CommandExecutionOptions {
  readonly scope: CommandExecutionScope;
  readonly readback: (request: DashboardCommandRequest, reply: CommandResult | BulkRunCommandOutcome, scope: CommandExecutionScope) => Promise<CommandReadbackVerification>;
  readonly publish?: (outcome: CommandOutcome) => void;
}

const READ_ONLY_FAMILIES: ReadonlySet<RetainedCommandRequest["family"]> = new Set(["start", "run", "gate", "workflow-batch", "notification", "ocr-review", "failure-resolution", "worker-browser", "assistant-model-preference"]);
const RESOLVABLE: ReadonlySet<DashboardCommandRequest["family"]> = new Set(["settings", "assistant-model-preference", "worker-browser"]);
type CheckOptions = CommandExecutionOptions & { readonly observe: (request: DashboardCommandRequest) => Promise<CommandResult | undefined> };

export class CommandExecutor {
  private readonly attempts = new Map<string, Attempt>();
  private readonly reservations = new AttemptReservations();
  constructor(private readonly currentScope: () => CommandExecutionScope | undefined) {}
  isCurrentAuthority(scope: CommandExecutionScope): boolean {
    return sameAuthority(this.currentScope(), scope);
  }

  retainedAttempts(): readonly RetainedCommandAttempt[] {
    return Object.freeze([...new Set(this.attempts.values())].flatMap(retainedAttempt));
  }

  async whenSettled(commandId: string): Promise<void> {
    const attempt = this.attempts.get(commandId);
    if (attempt?.state === "pending") await attempt.settling;
  }

  async execute(input: unknown, options: CommandExecutionOptions): Promise<CommandOutcome> {
    let request: RetainedCommandRequest;
    try {
      request = deepFreeze(typeof input === "object" && input !== null && "targets" in input
        ? BulkRunCommandRequestSchema.parse(input) : DashboardCommandRequestSchema.parse(input));
    } catch (cause) {
      return this.publish({ kind: "failed", commandId: "", feedback: commandFeedback("COMMAND_DISPATCH_FAILED"), cause }, options);
    }
    if (!sameScope(this.currentScope(), options.scope)) return this.publish(this.refuse(request.commandId, "scope-replaced"), options);
    if (request.requestedBy !== options.scope.actorId) return this.publish(this.refuse(request.commandId, "actor-mismatch"), options);
    const identities = [request.commandId, ...("targets" in request ? [request.bulkCommandId, ...commandsOf(request).map(command => command.commandId)] : [])];
    if (identities.some(id => this.attempts.has(id))) return this.publish(this.refuse(request.commandId, "identity-reused"), options);
    return this.send(draftAttempt(request, options.scope), options, "execute");
  }

  async check(commandId: string, options: CheckOptions): Promise<CommandOutcome> {
    const attempt = this.attempts.get(commandId);
    if (!attempt || "targets" in attempt.request || attempt.request.type === "apply-protected-settings") return this.publish(this.refuse(commandId, "attempt-unavailable"), options);
    if (!sameScope(this.currentScope(), options.scope) || !sameAuthority(attempt.scope, options.scope)) return this.publish(this.refuse(commandId, "scope-replaced"), options);
    const opened = attemptTransition(attempt.state, { type: "check", retained: commandAttemptView(attempt) });
    if ("refused" in opened) return this.publish(this.refuse(commandId, opened.refused), options);
    const request = attempt.request, key = lockKey(request);
    if (!this.reservations.holds(key, attempt)) return this.publish(this.refuse(commandId, "attempt-unavailable"), options);
    enter(attempt, opened);
    const release = this.reservations.settling([key]);
    const outcome = staleWorkerRefusal(request, await this.observe(request, options));
    const settled = attemptTransition(attempt.state, { type: "reply", via: "check", outcome, scopeCurrent: sameScope(this.currentScope(), options.scope) });
    enter(attempt, settled);
    release(settled);
    return this.publish(settled.outcome, options);
  }

  async replay(commandId: string, options: CommandExecutionOptions): Promise<CommandOutcome> {
    const attempt = this.attempts.get(commandId);
    if (attempt === undefined) return this.publish(this.refuse(commandId, "attempt-unavailable"), options);
    if (!sameScope(this.currentScope(), options.scope)) return this.publish(this.refuse(commandId, "scope-replaced"), options);
    if (attempt.scope.actorId !== options.scope.actorId) return this.publish(this.refuse(commandId, "actor-mismatch"), options);
    if (attempt.state === "pending" || attempt.request.type === "apply-protected-settings") return this.publish(this.refuse(commandId, "locked"), options);
    return this.send(attempt, options, "replay");
  }

  confirmCancelledSave(detail: RunDetailWire, scope: CommandExecutionScope): boolean {
    const attempt = this.attempts.get(detail.cancelledSaveSettlement?.commandId ?? "");
    if (attempt === undefined || "targets" in attempt.request || !sameScope(this.currentScope(), scope) || !sameScope(attempt.scope, scope)) return false;
    const readback = cancelledSaveSettlementFor(attempt.request, detail);
    if (readback === undefined) return false;
    const reply = attempt.outcome?.reply;
    const outcome: CommandOutcome = { kind: "confirmed", commandId: readback.commandId, readback, ...(reply === undefined ? {} : { reply }) };
    return resolveAttempt(attempt, outcome, this.reservations) !== undefined;
  }

  resolve(commandId: string, landed: boolean, scope: CommandExecutionScope, proof?: EditableSettingsWire): CommandOutcome | undefined {
    const attempt = this.attempts.get(commandId);
    if (attempt === undefined || "targets" in attempt.request || !RESOLVABLE.has(attempt.request.family) || attempt.request.type === "check-parked-write") return undefined;
    if (attempt.request.type === "apply-protected-settings") {
      if (attempt.outcome?.kind !== "uncertain" || !protectedResolution(attempt, this.currentScope(), scope, { landed, proof })) return undefined;
    } else if (!sameAuthority(attempt.scope, scope)) return undefined;
    const receipt = attempt.request.type === "apply-protected-settings" ? attempt.outcome?.reply : undefined;
    const outcome: CommandOutcome = landed ? { kind: "confirmed", commandId, readback: undefined, ...(receipt && { reply: receipt }) }
      : { kind: "refused", commandId, feedback: commandFeedback("COMMAND_REFUSED") };
    return resolveAttempt(attempt, outcome, this.reservations);
  }

  private refuse(commandId: string, reason: Extract<CommandOutcome, { kind: "refused" }>["reason"]): CommandOutcome {
    return { kind: "refused", commandId, reason, feedback: commandFeedback(reason === "scope-replaced" ? "DASHBOARD_AUTHORITY_REPLACED" : "COMMAND_REFUSED") };
  }
  private async observe(request: DashboardCommandRequest, options: CheckOptions): Promise<CommandOutcome> {
    const { commandId } = request;
    try {
      const observed = await options.observe(request);
      if (!sameScope(this.currentScope(), options.scope)) return uncertainOutcome(commandId, "scope-replaced");
      if (observed === undefined) return uncertainOutcome(commandId, "readback-unavailable");
      return await this.settle(request, checkedCommandResult(request, observed), options);
    } catch (cause) { return uncertainOutcome(commandId, cause); }
  }
  private async settle(request: DashboardCommandRequest, reply: CommandResult | BulkRunCommandOutcome, options: CommandExecutionOptions): Promise<CommandOutcome> {
    const { commandId } = request, unlanded = unlandedOutcome(request, reply);
    if (unlanded !== undefined) return unlanded;
    try {
      const readback = await options.readback(request, reply, options.scope);
      if (readback.state === "matched") return { kind: "confirmed", commandId, reply, readback: readback.evidence };
      if (readback.state === "conflict") return { kind: "conflict", commandId, reply, readback: readback.evidence, feedback: commandFeedback("COMMAND_CONFLICT") };
      return { kind: "uncertain", commandId, reply, cause: readback, feedback: commandFeedback("COMMAND_READBACK_MISMATCH") };
    } catch (cause) { return uncertainOutcome(commandId, cause, reply); }
  }
  private async send(attempt: Attempt, input: CommandExecutionOptions, origin: "execute" | "replay"): Promise<CommandOutcome> {
    const options = { ...input, scope: Object.freeze({ ...input.scope }) };
    const request = attempt.request;
    if (this.currentScope()?.readOnlyReason !== undefined && READ_ONLY_FAMILIES.has(request.family)) return this.publish(this.refuse(request.commandId, "not-attempted"), options);
    if (typeof options.readback !== "function") return this.publish({ kind: "failed", commandId: request.commandId, feedback: commandFeedback("COMMAND_DISPATCH_FAILED") }, options);
    const commands = commandsOf(request), keys = commands.map(lockKey);
    if (this.reservations.blocks(keys, attempt)) return this.publish(this.refuse(request.commandId, "locked"), options);
    const started = attemptTransition(attempt.state, { type: "dispatch", origin });
    if ("refused" in started) return this.publish(this.refuse(request.commandId, started.refused), options);
    enter(attempt, started);
    const release = this.reservations.hold(keys, attempt);
    this.attempts.set(request.commandId, attempt);
    if ("targets" in request) for (const id of [request.bulkCommandId, ...commands.map(command => command.commandId)]) this.attempts.set(id, attempt);
    const outcome = await this.dispatch(request, commands, options);
    const settled = attemptTransition(attempt.state, { type: "reply", via: "dispatch", outcome, scopeCurrent: sameScope(this.currentScope(), options.scope) });
    enter(attempt, settled);
    release(settled);
    attempt.outcome = this.publish(settled.outcome, options);
    return attempt.outcome;
  }
  private async dispatch(request: RetainedCommandRequest, commands: readonly DashboardCommandRequest[], options: CommandExecutionOptions): Promise<CommandOutcome> {
    const { commandId } = request;
    try {
      if (!("targets" in request)) return await this.settle(request, checkedCommandResult(request, await options.scope.client.executeCommand(request)), options);
      const reply = checkedBulkCommandResult(request, await options.scope.client.executeBulkCommand(request));
      if (reply.state === "refused") return { kind: "refused", commandId, reply, feedback: refusalFeedback(reply.code === "SAMPLE_RUN_REFUSED") };
      const outcomes: CommandOutcome[] = [];
      for (const [index, command] of commands.entries()) {
        const child = reply.results[index];
        outcomes.push(child === undefined ? this.refuse(command.commandId, "not-attempted") : await this.settle(command, child, options));
      }
      return bulkOutcome({ commandId, reply, children: Object.freeze(outcomes) }, refusalFeedback(allBulkChildrenRefusedAsSamples(reply.results, reply.requestedCount)));
    } catch (cause) {
      return beforeEffectRefusal(cause) ? { kind: "refused", commandId, feedback: commandFeedback("COMMAND_REFUSED"), cause } : uncertainOutcome(commandId, cause);
    }
  }
  private publish(outcome: CommandOutcome, options: CommandExecutionOptions): CommandOutcome {
    if (sameScope(this.currentScope(), options.scope)) {
      try { options.publish?.(outcome); }
      catch (cause) { return Object.freeze({ ...outcome, cause }); }
    }
    return Object.freeze(outcome);
  }
}
