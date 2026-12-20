import type { createAssistantController } from "./assistant-controller-model.js";
import type { AccountAccess } from "./assistant-account-model.js";
import type { AssistantAction } from "./assistant-model.js";
import type { AssistantQueries } from '../../client/index.js';
import { commandAttemptView } from '../../app/commands/command-outcome.js';
import { composeCommandRequest } from '../../app/commands/command-dispatch.js';
import { AssistantModelPreferenceCommandRequestSchema } from '../../../rules/commands/commands.js';
import { parseCommand } from '../../../rules/commands/parse-command.js';
import { LOCAL_OPERATOR_ACTOR_ID } from '../../../rules/identity/ids.js';
import { systemClock } from '../../../rules/time/clock.js';
import type { AssistantModelPreference } from "../../../models/config/assistant-model-preference.js";
import {
  ASSISTANT_FAILURES, AssistantModelPreferenceViewSchema, type AssistantModelPreferenceView, type AssistantStageResult,
} from '../../../models/dashboard/assistant.js';
import { createErrorCatalogFailure, formatErrorCatalogFailure } from '../../../models/failures/error-catalog.js';
import type { SessionStop } from './assistant-reply-parts-model.js';
import { refreshSessions, type ControllerContext, type Outstanding } from './assistant-controller-state.js';

type PreferenceOwner = Pick<Outstanding, 'binding' | 'abort'>;
type PreferenceSave = { kind: "saved"; view: AssistantModelPreferenceView } | { kind: "uncertain" } | { kind: "refused"; text: string };

function preferenceCommand({ profileId, epoch, revision }: AssistantModelPreferenceView, payload: AssistantModelPreference) {
  return AssistantModelPreferenceCommandRequestSchema.parse({
    commandId: crypto.randomUUID(), requestedAt: systemClock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    source: 'dashboard-assistant-model-preference', family: "assistant-model-preference", type: "set-assistant-model-preference",
    target: { profileId, epoch, expectedRevision: revision }, payload,
  });
}

function preferenceVerdict(view: AssistantModelPreferenceView, actual: AssistantModelPreferenceView, { slug, effort }: AssistantModelPreference) {
  return actual.profileId === view.profileId && actual.epoch === view.epoch && actual.revision === view.revision + 1
    && actual.preference.slug === slug && actual.preference.effort === effort ? "matched" as const : "mismatch" as const;
}

export async function savePreference(
  client: AssistantQueries, preference: AssistantModelPreference, { binding, abort: { signal } }: PreferenceOwner, current: () => boolean,
): Promise<PreferenceSave> {
  const refused = (text: string = ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE) => ({ kind: "refused" as const, text });
  if (client.assistantModelPreference === undefined) return refused();
  const view = AssistantModelPreferenceViewSchema.parse(await client.assistantModelPreference(signal));
  const { commands } = binding;
  if (!current() || commands === undefined) return refused();
  const { scope, feedback } = commands;
  if (scope.actorId !== LOCAL_OPERATOR_ACTOR_ID || !Object.is(scope.client, client)) return refused();
  const outcome = await commands.executor.execute(preferenceCommand(view, preference), {
    scope, publish: feedback,
    readback: async () => {
      if (!current() || client.assistantModelPreference === undefined) return { state: "mismatch", evidence: 'authority-changed' };
      const evidence = AssistantModelPreferenceViewSchema.parse(await client.assistantModelPreference(signal));
      return { state: current() ? preferenceVerdict(view, evidence, preference) : "mismatch", evidence };
    },
  });
  if (commandAttemptView(outcome).view === "unknown") return { kind: "uncertain" };
  if (outcome.kind !== "confirmed") return refused(outcome.feedback.text);
  const actual = AssistantModelPreferenceViewSchema.parse(outcome.readback);
  if (current()) binding.preferenceChanged?.(actual, true);
  return { kind: "saved", view: actual };
}

function dispatchFailure(code: 'COMMAND_DISPATCH_FAILED' | 'COMMAND_REFUSED', cause: unknown) {
  return { kind: 'failed' as const, commandId: '', cause, feedback: formatErrorCatalogFailure(createErrorCatalogFailure(code, {})) };
}

export async function choosePreference(ctx: ControllerContext, preference: AssistantModelPreference): Promise<void> {
  if (ctx.retired) return;
  const { binding } = ctx;
  const current = () => !ctx.retired && ctx.binding === binding;
  try {
    await savePreference(ctx.client, preference, { binding, abort: new AbortController() }, current);
  } catch (cause) {
    if (current()) binding.commands?.feedback(dispatchFailure('COMMAND_DISPATCH_FAILED', cause));
  }
}

const sessionOf = (ctx: ControllerContext, runId: string) => ctx.state.sessions?.find(session => session.runId === runId);

export async function stopSession(ctx: ControllerContext, { runId }: SessionStop): Promise<void> {
  if (ctx.retired || ctx.binding.commands === undefined) return;
  await refreshSessions(ctx);
  const { commands } = ctx.binding;
  const before = sessionOf(ctx, runId);
  if (ctx.retired || commands === undefined || !before?.stop) return;
  const { scope, feedback, executor } = commands;
  const { descriptor, runId: target } = before.stop;
  const composed = composeCommandRequest(descriptor, { runId: target, expectedVersion: descriptor.expectedVersion }, { actorId: scope.actorId, source: 'queue' });
  if (composed.state === 'refused') {
    feedback(dispatchFailure('COMMAND_REFUSED', composed.reason));
    return;
  }
  const outcome = await executor.execute(parseCommand(composed.request), {
    scope, publish: feedback,
    readback: async (_request, reply) => {
      await refreshSessions(ctx);
      const after = sessionOf(ctx, runId);
      const applied = "state" in reply && (reply.state === "applied" || reply.state === "already-applied");
      return { state: applied && (after?.stop == null || after.rowRevision !== before.rowRevision) ? "matched" : "mismatch", evidence: after ?? null };
    },
  });
  if (outcome.kind !== 'confirmed') await refreshSessions(ctx);
}

export async function stageAttachment(ctx: ControllerContext, file: Readonly<{ name: string; mediaType: string; bytes: Uint8Array }>): Promise<AssistantStageResult> {
  if (ctx.client.assistantStageAttachment === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE);
  return ctx.client.assistantStageAttachment(ctx.conversationId, file);
}

export function controllerActions(controller: ReturnType<typeof createAssistantController>, { readOnlyReason, readChecking }: AccountAccess) {
  const writable = readOnlyReason === undefined;
  return {
    stageAttachment: (file: Parameters<ReturnType<typeof createAssistantController>["stage"]>[0]) => writable ? controller.stage(file) : Promise.reject(Error(readOnlyReason)),
    stop: (target: Parameters<ReturnType<typeof createAssistantController>["stop"]>[0]) => writable ? controller.stop(target) : Promise.resolve(),
    chooseModel: (preference: AssistantModelPreference) => !writable || readChecking() ? Promise.resolve() : controller.choose(preference),
    onAction: (action: AssistantAction) => {
      if (writable && (!readChecking() || action.type !== 'send' && action.type !== 'retry')) controller.action(action);
    },
  };
}
