import { attemptUnresolved, commandAttemptView } from "../../app/commands/command-outcome.js";
import { checkCommand } from "./session-preview-check.js";
import { requireBinding, scopeMatches, type NativeAttempt, type PortContext, type RetainedAttempt } from "./session-preview-attempt.js";
import { label, type SessionCommandBinding, type SessionPreviewCommandPort, type SessionPreviewOperation, type SessionPreviewRequest } from "./session-preview-contract.js";
import { sendCommand } from "./session-preview-send.js";
import type { SessionControl } from "./sessions-view-model.js";

const CONTROL_TYPES = ["pause-worker", "resume-worker", "retry-worker", "stop-worker", "remove-worker"];

function controlCommandOf(command: RetainedAttempt["request"]) {
  if ("targets" in command || command.family !== "worker-browser") return undefined;
  if (!CONTROL_TYPES.includes(command.type) || !("workerId" in command.target)) return undefined;
  return { command, workerId: command.target.workerId, action: command.type.replace(/-worker$/u, "") as SessionControl };
}

function operationState(request: SessionPreviewRequest, retained: RetainedAttempt): SessionPreviewOperation {
  const outcome = retained.outcome;
  if (outcome?.kind === "confirmed") return { request, state: "confirmed", message: `${label(request)} confirmed` };
  if (retained.state === "pending" || outcome === undefined || commandAttemptView(outcome).view === "unknown") return { request, state: "pending", message: `${label(request)} requested…` };
  return { request, state: "refused", message: outcome.feedback.text, code: outcome.feedback.code };
}

function retainedOperation(ctx: PortContext, binding: SessionCommandBinding, retained: RetainedAttempt, settled = false): SessionPreviewOperation | undefined {
  const control = controlCommandOf(retained.request);
  if (control === undefined || !attemptUnresolved(retained) && !settled || !scopeMatches(binding, retained)) return undefined;
  const { command } = control;
  const request: SessionPreviewRequest = { id: command.commandId, target: control.workerId, action: control.action };
  if (!ctx.attempts.has(request.id)) {
    const attempt: NativeAttempt = { body: JSON.stringify(request), actor: binding.scope.actorId, client: binding.client, authority: binding.scope.authority, commands: [command], expected: 1 };
    ctx.attempts.set(request.id, attempt);
  }
  return operationState(request, retained);
}

async function abandonAttempt(ctx: PortContext, request: SessionPreviewRequest): Promise<void> {
  const binding = ctx.current().binding;
  for (const command of ctx.attempts.get(request.id)?.commands ?? []) {
    await binding?.executor.whenSettled(command.commandId);
    binding?.executor.resolve(command.commandId, false, binding.scope);
  }
}

function retainedOperations(ctx: PortContext): readonly SessionPreviewOperation[] {
  const binding = ctx.current().binding;
  return binding === undefined ? [] : binding.executor.retainedAttempts().flatMap(retained => retainedOperation(ctx, binding, retained) ?? []);
}

async function afterSettled(ctx: PortContext, request: SessionPreviewRequest): Promise<SessionPreviewOperation | undefined> {
  const binding = requireBinding(ctx);
  await binding.executor.whenSettled(request.id);
  const retained = requireBinding(ctx).executor.retainedAttempts().find(attempt => attempt.request.commandId === request.id);
  return retained === undefined ? undefined : retainedOperation(ctx, requireBinding(ctx), retained, true);
}

export function createSessionPreviewPort(current: PortContext["current"]): SessionPreviewCommandPort {
  const ctx: PortContext = { attempts: new Map<string, NativeAttempt>(), current };
  return {
    abandon: request => abandonAttempt(ctx, request),
    retained: () => retainedOperations(ctx),
    afterSettled: request => afterSettled(ctx, request),
    send: request => sendCommand(ctx, request),
    check: (request, signal) => checkCommand(ctx, request, signal),
  };
}
