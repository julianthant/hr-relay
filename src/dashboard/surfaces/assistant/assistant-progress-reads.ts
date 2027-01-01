import { refreshProgress, type ControllerContext } from './assistant-controller-state.js';

export type ProgressTimer = (run: () => void) => ReturnType<typeof setTimeout>;

export function restoreVisibleProgress(ctx: ControllerContext, lifetime: AbortSignal): void {
  if (ctx.retired || !ctx.progressOpen || ctx.outstanding !== undefined || lifetime.aborted) return;
  ctx.restoringProgress?.abort();
  const visit = new AbortController(), page = globalThis.document;
  ctx.restoringProgress = visit;
  const { binding, conversationId } = ctx;
  let reading: AbortController | undefined;
  const visible = () => page?.visibilityState !== 'hidden';
  const current = () => ctx.restoringProgress === visit && !ctx.retired && ctx.progressOpen
    && ctx.binding === binding && ctx.conversationId === conversationId && ctx.outstanding === undefined && ctx.state.turnQueue === undefined;

  function pause(): void {
    reading?.abort();
    reading = undefined;
  }
  function cancel(): void {
    visit.abort();
  }
  function stop(): void {
    pause();
    page?.removeEventListener('visibilitychange', viewChanged);
    lifetime.removeEventListener('abort', cancel);
    visit.signal.removeEventListener('abort', stop);
    if (ctx.restoringProgress === visit) ctx.restoringProgress = undefined;
  }
  function viewChanged(): void {
    if (!current()) {
      stop();
      return;
    }
    if (!visible()) {
      pause();
      return;
    }
    if (reading !== undefined) return;
    const request = new AbortController();
    reading = request;
    void refreshProgress(ctx, request.signal, () => current() && visible()).then(() => {
      if (reading !== request) return;
      reading = undefined;
      if (visible()) stop();
    });
  }

  visit.signal.addEventListener('abort', stop, { once: true });
  lifetime.addEventListener('abort', cancel, { once: true });
  page?.addEventListener('visibilitychange', viewChanged);
  viewChanged();
}

export function watchProgress(ctx: ControllerContext, lifetime: AbortSignal, timer: ProgressTimer, current: () => boolean): () => void {
  if (ctx.client.assistantConversation === undefined) return () => {};
  let handle: ReturnType<typeof setTimeout> | undefined;
  let reading: AbortController | undefined;
  const page = globalThis.document;
  const admitted = () => ctx.progressOpen && page?.visibilityState !== 'hidden' && !lifetime.aborted && current();
  let visible = admitted();

  function pause(): void {
    clearTimeout(handle);
    handle = undefined;
    reading?.abort();
    reading = undefined;
  }
  function read(): void {
    handle = undefined;
    if (!admitted() || reading !== undefined) return;
    const request = new AbortController();
    reading = request;
    void refreshProgress(ctx, request.signal, admitted).then(() => {
      if (reading !== request) return;
      reading = undefined;
      schedule();
    });
  }
  function schedule(): void {
    if (admitted() && reading === undefined) handle ??= timer(read);
  }
  function visibilityChanged(): void {
    const next = admitted();
    if (next === visible) return;
    visible = next;
    if (visible) read();
    else pause();
  }
  function stop(): void {
    pause();
    if (ctx.progressChanged === visibilityChanged) ctx.progressChanged = undefined;
    page?.removeEventListener('visibilitychange', visibilityChanged);
    lifetime.removeEventListener('abort', stop);
  }

  ctx.progressChanged = visibilityChanged;
  page?.addEventListener('visibilitychange', visibilityChanged);
  lifetime.addEventListener('abort', stop, { once: true });
  schedule();
  return stop;
}
