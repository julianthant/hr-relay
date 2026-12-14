import type { DashboardDayWire } from "../../../models/dashboard/projection.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import { READBACK_READ_DEADLINE_MS } from "../../app/commands/command-readback.js";
import { commandAttemptView } from "../../app/commands/command-outcome.js";
import type { CommandExecutionOptions, CommandOutcome, CommandExecutor } from "../../app/commands/command-executor.js";
import type { DashboardClient } from "../../client/index.js";
import { readWithDeadline } from "../../client/read-deadline.js";
import { sessionCommandEffect } from "./session-command-effect.js";
import { FAILED, type SessionCommandBinding, type SessionPreviewRequest, type SessionPreviewResult } from "./session-preview-contract.js";
import { sessionsFromDay } from "./sessions-view-model.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";

export type NativeAttempt = {
  readonly body: string;
  readonly actor: string;
  readonly client: DashboardClient;
  readonly authority: object;
  readonly commands: CommandRequest[];
  readonly expected: number;
  sampleStopWorkerId?: string;
  snapshot?: DashboardDayWire;
  cause?: unknown;
};

export type PortContext = Readonly<{
  attempts: Map<string, NativeAttempt>;
  current: () => Readonly<{ binding?: SessionCommandBinding; catalog: readonly WorkflowCatalogEntry[] }>;
}>;

export function openAttempt(ctx: PortContext, binding: SessionCommandBinding, request: SessionPreviewRequest, commands: CommandRequest[]): NativeAttempt {
  const { actorId, authority } = binding.scope;
  const attempt: NativeAttempt = { body: JSON.stringify(request), actor: actorId, client: binding.client, authority, commands,
    expected: request.action === "refresh" ? request.browserIds.length : 1 };
  ctx.attempts.set(request.id, attempt);
  return attempt;
}

export type RetainedAttempt = ReturnType<CommandExecutor["retainedAttempts"]>[number];

const commandFeedback = () => formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_REFUSED", {})).text;

export const refusedResult = (request: SessionPreviewRequest): SessionPreviewResult => ({ id: request.id, state: "refused", message: commandFeedback() });

export const uncertainResult = (request: SessionPreviewRequest): SessionPreviewResult => ({ id: request.id, state: "uncertain", message: FAILED[request.action] });

export function requireBinding(ctx: PortContext): SessionCommandBinding {
  const binding = ctx.current().binding;
  if (binding === undefined) throw new Error("SESSION_AUTHORITY_UNAVAILABLE");
  return binding;
}

export function scopeMatches(binding: SessionCommandBinding, retained: RetainedAttempt): boolean {
  return retained.scope.actorId === binding.scope.actorId && retained.scope.client === binding.scope.client && retained.scope.authority === binding.scope.authority;
}

export function attemptValid(ctx: PortContext, attempt: NativeAttempt, binding: SessionCommandBinding): boolean {
  const next = requireBinding(ctx);
  return attempt.actor === binding.scope.actorId && attempt.client === binding.client && attempt.authority === binding.scope.authority
    && next.scope === binding.scope && next.client === binding.client;
}

export async function readAttempt(ctx: PortContext, attempt: NativeAttempt, binding: SessionCommandBinding, signal?: AbortSignal): Promise<DashboardDayWire> {
  const day = await readWithDeadline(requestSignal => binding.client.dashboardDay(binding.day, requestSignal), "READBACK_DEADLINE", READBACK_READ_DEADLINE_MS, signal);
  if (!attemptValid(ctx, attempt, binding)) throw new Error("SESSION_AUTHORITY_REPLACED");
  attempt.snapshot = day;
  return day;
}

export function executionOptions(ctx: PortContext, attempt: NativeAttempt, binding: SessionCommandBinding, signal?: AbortSignal): CommandExecutionOptions {
  return { scope: binding.scope,
    readback: async (command, reply) => {
      const day = await readAttempt(ctx, attempt, binding, signal);
      const matched = "state" in reply && (reply.state === "applied" || reply.state === "already-applied") && sessionCommandEffect(day, command, attempt.sampleStopWorkerId);
      return { state: matched ? "matched" : "mismatch", evidence: day.day };
    },
  };
}

function fullyConfirmed(attempt: NativeAttempt, refused: boolean): boolean {
  const snapshot = attempt.snapshot;
  return snapshot !== undefined && !refused && attempt.commands.length === attempt.expected
    && attempt.commands.every(command => sessionCommandEffect(snapshot, command, attempt.sampleStopWorkerId));
}

export function attemptResult(ctx: PortContext, request: SessionPreviewRequest, attempt: NativeAttempt, outcome?: CommandOutcome): SessionPreviewResult {
  const snapshot = attempt.snapshot;
  const refusal = outcome !== undefined && outcome.kind !== "confirmed" ? outcome : undefined;
  const data = snapshot === undefined ? undefined : sessionsFromDay(snapshot, ctx.current().catalog, requireBinding(ctx).now());
  if (fullyConfirmed(attempt, refusal !== undefined)) return { id: request.id, state: "confirmed", data };
  return { id: request.id,
    state: attempt.commands.length === 1 && refusal !== undefined && commandAttemptView(refusal).view !== "unknown" ? "refused" : "uncertain",
    code: refusal?.feedback.code,
    message: refusal === undefined ? FAILED[request.action] : refusal.feedback.text, data };
}
