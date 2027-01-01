import type { AssistantModelPreference } from '../../../models/config/assistant-model-preference.js';
import type { AssistantQueries } from '../../client/index.js';
import { choosePreference, stageAttachment } from './assistant-controller-commands.js';
import {
  abortTurn, bindController, createControllerContext, refreshProgress, retire, subscribe,
  type AssistantControllerHistory, type Binding,
} from './assistant-controller-state.js';
import type { AssistantAction } from './assistant-model.js';
import { controllerAction } from './assistant-respond-model.js';
import type { ProgressTimer } from './assistant-progress-reads.js';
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
    responsePending: () => ctx.outstanding !== undefined,
    showProgress(open: boolean) {
      ctx.progressOpen = open;
      if (!open) ctx.restoringProgress?.abort();
      ctx.progressChanged?.();
    },
    ...createTurnQueue(ctx),
    restoreProgress(signal: AbortSignal) {
      if (ctx.retired || !ctx.progressOpen || ctx.outstanding !== undefined || signal.aborted) return;
      ctx.restoringProgress?.abort();
      const request = new AbortController();
      ctx.restoringProgress = request;
      const { binding, conversationId } = ctx;
      const owned = () => ctx.restoringProgress === request;
      return refreshProgress(ctx, AbortSignal.any([signal, request.signal]), () => owned()
        && !ctx.retired && ctx.binding === binding && ctx.conversationId === conversationId && ctx.outstanding === undefined).finally(() => {
        if (owned()) ctx.restoringProgress = undefined;
      });
    },
    retire: () => retire(ctx),
    stage: (file: Parameters<typeof stageAttachment>[1]) => stageAttachment(ctx, file),
    choose: (preference: AssistantModelPreference) => choosePreference(ctx, preference),
    bind: (next: Binding) => bindController(ctx, next),
    action: (action: AssistantAction) => controllerAction(ctx, action, progressTimer),
  });
}
