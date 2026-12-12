import { commandAttemptView } from '../../app/commands/command-outcome.js';
import { composeCommandRequest } from '../../app/commands/command-dispatch.js';
import { AssistantModelPreferenceCommandRequestSchema } from '../../../rules/commands/commands.js';
import { parseCommand } from '../../../rules/commands/parse-command.js';
import { LOCAL_OPERATOR_ACTOR_ID } from '../../../rules/identity/ids.js';
import { systemClock } from '../../../rules/time/clock.js';
import type { AssistantModelPreference } from "../../../models/config/assistant-model-preference.js";
import { ASSISTANT_FAILURES, AssistantModelPreferenceViewSchema, type AssistantModelPreferenceView, type AssistantStageResult } from '../../../models/dashboard/assistant.js';
import { createErrorCatalogFailure, formatErrorCatalogFailure } from '../../../models/failures/error-catalog.js';
import type { SessionStop } from './assistant-reply-parts-model.js';
import { refreshSessions, type Binding, type ControllerContext } from './assistant-controller-state.js';

type PreferenceScope = Readonly<{ owner: Binding; signal: AbortSignal; current: () => boolean }>;
type PreferenceSave = { kind: "saved"; view: AssistantModelPreferenceView } | { kind: "uncertain" } | { kind: "refused"; text: string };

function preferenceCommand(view: AssistantModelPreferenceView, preference: AssistantModelPreference) {
  return AssistantModelPreferenceCommandRequestSchema.parse({ commandId: crypto.randomUUID(), requestedAt: systemClock.now().toISOString(),
    requestedBy: LOCAL_OPERATOR_ACTOR_ID, source: 'dashboard-assistant-model-preference', family: "assistant-model-preference", type: "set-assistant-model-preference",
    target: { profileId: view.profileId, epoch: view.epoch, expectedRevision: view.revision }, payload: preference });
}

async function preferenceReadback(ctx: ControllerContext, view: AssistantModelPreferenceView, preference: AssistantModelPreference, { signal, current }: PreferenceScope) {
  if (!current() || ctx.client.assistantModelPreference === undefined) return { state: "mismatch" as const, evidence: 'authority-changed' };
  const actual = AssistantModelPreferenceViewSchema.parse(await ctx.client.assistantModelPreference(signal));
  if (!current() || actual.profileId !== view.profileId || actual.epoch !== view.epoch) return { state: "mismatch" as const, evidence: actual };
  return { state: actual.revision === view.revision + 1 && actual.preference.slug === preference.slug
    && actual.preference.effort === preference.effort ? "matched" as const : "mismatch" as const, evidence: actual };
}

export async function savePreference(ctx: ControllerContext, preference: AssistantModelPreference, scope: PreferenceScope): Promise<PreferenceSave> {
  const { client } = ctx;
  if (client.assistantModelPreference === undefined) return { kind: "refused", text: ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE };
  const view = AssistantModelPreferenceViewSchema.parse(await client.assistantModelPreference(scope.signal));
  const commands = scope.owner.commands;
  if (!scope.current() || commands === undefined || commands.scope.actorId !== LOCAL_OPERATOR_ACTOR_ID || !Object.is(commands.scope.client, client)) {
    return { kind: "refused", text: ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE };
  }
  const outcome = await commands.executor.execute(preferenceCommand(view, preference), { scope: commands.scope, publish: commands.feedback,
    readback: () => preferenceReadback(ctx, view, preference, scope) });
  if (commandAttemptView(outcome).view === "unknown") return { kind: "uncertain" };
  if (outcome.kind !== "confirmed") return { kind: "refused", text: outcome.feedback.text };
  const actual = AssistantModelPreferenceViewSchema.parse(outcome.readback);
  if (scope.current()) scope.owner.preferenceChanged?.(actual, true);
  return { kind: "saved", view: actual };
}

export async function choosePreference(ctx: ControllerContext, preference: AssistantModelPreference): Promise<void> {
  if (ctx.retired) return;
  const owner = ctx.binding, signal = new AbortController().signal;
  const current = () => !ctx.retired && ctx.binding === owner;
  try { await savePreference(ctx, preference, { owner, signal, current }); }
  catch (cause) {
    if (current()) owner.commands?.feedback({ kind: 'failed', commandId: '', cause,
      feedback: formatErrorCatalogFailure(createErrorCatalogFailure('COMMAND_DISPATCH_FAILED', {})) });
  }
}

const sessionOf = (ctx: ControllerContext, runId: string) => ctx.state.sessions?.find(session => session.runId === runId);

export async function stopSession(ctx: ControllerContext, stop: SessionStop): Promise<void> {
  if (ctx.retired || ctx.binding.commands === undefined) return;
  await refreshSessions(ctx);
  const commands = ctx.binding.commands, fresh = sessionOf(ctx, stop.runId)?.stop ?? null;
  if (ctx.retired || commands === undefined || fresh === null) return;
  const composed = composeCommandRequest(fresh.descriptor, { runId: fresh.runId, expectedVersion: fresh.descriptor.expectedVersion },
    { actorId: commands.scope.actorId, source: 'queue' });
  if (composed.state === 'refused') {
    commands.feedback({ kind: 'failed', commandId: '', cause: composed.reason, feedback: formatErrorCatalogFailure(createErrorCatalogFailure('COMMAND_REFUSED', {})) });
    return;
  }
  const before = sessionOf(ctx, stop.runId);
  const outcome = await commands.executor.execute(parseCommand(composed.request), { scope: commands.scope, publish: commands.feedback,
    readback: async (_request, reply) => {
      await refreshSessions(ctx);
      const after = sessionOf(ctx, stop.runId);
      const applied = "state" in reply && (reply.state === "applied" || reply.state === "already-applied");
      return { state: applied && (after === undefined || after.stop === null || after.rowRevision !== before?.rowRevision) ? "matched" : "mismatch", evidence: after ?? null };
    } });
  if (outcome.kind !== 'confirmed') await refreshSessions(ctx);
}

export async function stageAttachment(ctx: ControllerContext, file: Readonly<{ name: string; mediaType: string; bytes: Uint8Array }>): Promise<AssistantStageResult> {
  if (ctx.client.assistantStageAttachment === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE);
  return ctx.client.assistantStageAttachment(ctx.conversationId, file);
}
