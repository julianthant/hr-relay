export const ROW_REVISION_WAIT_MS = 5000;

export function createPause(ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    stop, waiting: () => timer !== undefined,
    start(then: () => void, delay = ms) {
      stop();
      timer = setTimeout(() => {
        timer = undefined;
        then();
      }, delay);
    },
  };
}

export function createRowWait(ms = ROW_REVISION_WAIT_MS) {
  const pause = createPause(ms);
  let past = 0;
  return {
    wait(actedOn: number, held: number, reopen: () => void) {
      pause.stop();
      if (held > actedOn) return;
      past = actedOn;
      pause.start(reopen);
    },
    observe(held: number) { if (pause.waiting() && held > past) pause.stop(); },
    stop: pause.stop,
  };
}
