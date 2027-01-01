import { refreshProgress, type ControllerContext } from './assistant-controller-state.js';

export type ProgressTimer = (run: () => void) => ReturnType<typeof setTimeout>;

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
    void refreshProgress(ctx, request.signal, current).then(() => {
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
