import type { AssistantModelPreference } from '../../../models/config/assistant-model-preference.js';
import type { AssistantQueries } from '../../client/index.js';
import { choosePreference, stageAttachment } from './assistant-controller-commands.js';
import {
  abortTurn, bindController, createControllerContext, refreshProgress, retire, subscribe,
  type AssistantControllerHistory, type Binding,
} from './assistant-controller-state.js';
import type { AssistantAction } from './assistant-model.js';
import { ownsDirectTurn, recoverDirect } from './assistant-direct-recovery.js';
import { controllerAction } from './assistant-respond-model.js';
import { createTurnQueue } from './assistant-turn-queue-model.js';

export function buildAssistantController(
  client: AssistantQueries,
  initialBinding: Binding,
  history?: AssistantControllerHistory,
) {
  const ctx = createControllerContext(client, initialBinding, history);
  const queue = createTurnQueue(ctx);
  function readProgress(signal: AbortSignal) {
    const { binding, outstanding, recovery } = ctx;
    return refreshProgress(ctx, signal, view => {
      if (recovery && ctx.recovery === recovery && ownsDirectTurn(ctx, recovery) && history?.observe?.(view)) recoverDirect(ctx);
      return !ctx.retired && ctx.binding === binding && ctx.outstanding === outstanding && ctx.recovery === recovery;
    });
  }
  return Object.freeze({
    showTitle: ctx.title?.show,
    snapshot: () => ctx.state,
    recovering: () => ctx.recovery !== undefined && ownsDirectTurn(ctx, ctx.recovery),
    reconcile: () => recoverDirect(ctx),
    subscribe: (listener: () => void) => subscribe(ctx, listener),
    abort: () => abortTurn(ctx),
    ...queue,
    readProgress,
    readChat: (signal: AbortSignal) => ctx.state.turnQueue && !ctx.recovery && client.assistantChangeTurn ? queue.followQueue(signal) : readProgress(signal),
    retire: () => retire(ctx),
    stage: (file: Parameters<typeof stageAttachment>[1]) => stageAttachment(ctx, file),
    choose: (preference: AssistantModelPreference) => choosePreference(ctx, preference),
    bind(next: Binding) {
      bindController(ctx, next);
      recoverDirect(ctx);
    },
    action: (action: AssistantAction) => controllerAction(ctx, action),
  });
}
