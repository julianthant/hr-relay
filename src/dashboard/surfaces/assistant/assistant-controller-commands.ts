import type { createAssistantController } from "./assistant-controller-model.js";
import type { AccountAccess } from "./assistant-account-model.js";
import type { AssistantAction, AssistantState } from "./assistant-model.js";
import { commandAttemptView } from '../../app/commands/command-outcome.js';
import { AssistantModelPreferenceCommandRequestSchema } from '../../../rules/commands/commands.js';
import { LOCAL_OPERATOR_ACTOR_ID } from '../../../rules/identity/ids.js';
import { systemClock } from '../../../rules/time/clock.js';
import type { AssistantModelPreference } from "../../../models/config/assistant-model-preference.js";
import {
  ASSISTANT_FAILURES, AssistantModelPreferenceViewSchema, type AssistantModelPreferenceView, type AssistantStageResult,
} from '../../../models/dashboard/assistant.js';
import { createErrorCatalogFailure, formatErrorCatalogFailure } from '../../../models/failures/error-catalog.js';
import type { ControllerContext, Outstanding } from './assistant-controller-state.js';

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
  ctx: ControllerContext, preference: AssistantModelPreference, { binding, abort: { signal } }: PreferenceOwner, current: () => boolean,
): Promise<PreferenceSave> {
  const { client } = ctx;
  const refused = (text: string = ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE) => ({ kind: "refused" as const, text });
  if (client.assistantModelPreference === undefined) return refused();
  const view = AssistantModelPreferenceViewSchema.parse(await client.assistantModelPreference(signal));
  const { commands } = ctx;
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

function dispatchFailure(cause: unknown) {
  return { kind: 'failed' as const, commandId: '', cause, feedback: formatErrorCatalogFailure(createErrorCatalogFailure('COMMAND_DISPATCH_FAILED', {})) };
}

export async function choosePreference(ctx: ControllerContext, preference: AssistantModelPreference): Promise<void> {
  if (ctx.retired) return;
  const { binding } = ctx;
  const current = () => !ctx.retired && ctx.binding === binding;
  try {
    await savePreference(ctx, preference, { binding, abort: new AbortController() }, current);
  } catch (cause) {
    if (current()) ctx.commands?.feedback(dispatchFailure(cause));
  }
}

export async function stageAttachment(ctx: ControllerContext, file: Readonly<{ name: string; mediaType: string; bytes: Uint8Array }>): Promise<AssistantStageResult> {
  if (ctx.client.assistantStageAttachment === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE);
  return ctx.client.assistantStageAttachment(ctx.conversationId, file);
}

function textRetry({ turn, messages }: AssistantState) {
  return turn.state === 'failed' && !turn.staged?.length && !messages.at(-1)?.attachments?.length;
}

export function controllerActions(controller: ReturnType<typeof createAssistantController>, { readOnlyReason, readChecking }: AccountAccess, canDispatch: (textOnly?: boolean) => boolean,
  filesBlocked: boolean) {
  const writable = readOnlyReason === undefined;
  return {
    filesBlocked,
    retryBlocked: filesBlocked && !textRetry(controller.snapshot()),
    stageAttachment: (file: Parameters<ReturnType<typeof createAssistantController>["stage"]>[0]) =>
      canDispatch() ? controller.stage(file) : Promise.reject(Error(readOnlyReason ?? ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE)),
    chooseModel: (preference: AssistantModelPreference) => !writable || readChecking() ? Promise.resolve() : controller.choose(preference),
    onAction: (action: AssistantAction) => {
      if (!writable || action.type === 'retry' && !canDispatch(textRetry(controller.snapshot()))) return;
      if (action.type === 'send' && !canDispatch(!action.staged?.length && !action.attachments?.length)) return;
      controller.action(action);
    },
  };
}
