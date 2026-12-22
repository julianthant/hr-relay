import type { AssistantModelPreference } from '../../../models/config/assistant-model-preference.js';
import type { AssistantQueries } from '../../client/index.js';
import { choosePreference, stageAttachment, stopSession } from './assistant-controller-commands.js';
import {
  abortTurn, bindController, createControllerContext, refreshProgress, refreshSessions, retire, subscribe,
  type AssistantControllerHistory, type Binding,
} from './assistant-controller-state.js';
import type { AssistantAction } from './assistant-model.js';
import { controllerAction, type ProgressTimer } from './assistant-respond-model.js';
import { createTurnQueue } from './assistant-turn-queue-model.js';

export function buildAssistantController(
  client: AssistantQueries,
  initialBinding: Binding,
  progressTimer: ProgressTimer,
  history?: AssistantControllerHistory,
) {
  const ctx = createControllerContext(client, initialBinding, history);
  return Object.freeze({
    snapshot: () => ctx.state,
    subscribe: (listener: () => void) => subscribe(ctx, listener),
    abort: () => abortTurn(ctx),
    ...createTurnQueue(ctx),
    restoreProgress(signal: AbortSignal) {
      const owner = ctx.binding;
      return refreshProgress(ctx, signal, () => !ctx.retired && ctx.binding === owner && ctx.outstanding === undefined);
    },
    refreshSessions: (signal?: AbortSignal) => refreshSessions(ctx, signal),
    retire: () => retire(ctx),
    stop: (stop: Parameters<typeof stopSession>[1]) => stopSession(ctx, stop),
    stage: (file: Parameters<typeof stageAttachment>[1]) => stageAttachment(ctx, file),
    choose: (preference: AssistantModelPreference) => choosePreference(ctx, preference),
    bind: (next: Binding) => bindController(ctx, next),
    action: (action: AssistantAction) => controllerAction(ctx, action, progressTimer),
  });
}
