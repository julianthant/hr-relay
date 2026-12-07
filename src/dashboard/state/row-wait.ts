export const ROW_REVISION_WAIT_MS = 5000;

export function createRowWait(ms = ROW_REVISION_WAIT_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined, past = 0;
  const stop = () => { clearTimeout(timer); timer = undefined; };
  return {
    wait(actedOn: number, held: number, reopen: () => void) {
      stop();
      if (held > actedOn) return;
      past = actedOn;
      timer = setTimeout(() => { timer = undefined; reopen(); }, ms);
    },
    observe(held: number) { if (timer !== undefined && held > past) stop(); },
    stop,
  };
}
