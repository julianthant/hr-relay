import { once } from "node:events";

export async function waitForFixturePageClose(event: "close", options: { signal: AbortSignal; timeout: number }): Promise<void> {
  const signal = options.timeout > 0 ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeout)]) : options.signal;
  await once(new EventTarget(), event, { signal });
}

type CommitClick = Pick<Event, "isTrusted" | "preventDefault" | "stopImmediatePropagation"> & { composedPath(): unknown[] };

export function fakeCommitHandle(click: () => Promise<void>) {
  const events = new EventTarget();
  const view = {
    setTimeout, clearTimeout,
    addEventListener(type: string, listen: (event: CommitClick) => void, options: AddEventListenerOptions) {
      events.addEventListener(type, event => listen({
        isTrusted: true,
        composedPath: () => [element, view],
        preventDefault: () => event.preventDefault(),
        stopImmediatePropagation: () => event.stopImmediatePropagation(),
      }), options);
    },
  };
  const element = { ownerDocument: { defaultView: view } };
  return {
    evaluate: async <T>(read: (node: typeof element) => T) => read(element),
    evaluateHandle: async <T, A>(create: (node: typeof element, arg: A) => T, arg: A) => {
      const value = create(element, arg);
      return { evaluate: async <R>(read: (state: T) => R) => read(value), dispose: async () => {} };
    },
    async click({ signal }: { signal: AbortSignal }) {
      signal.throwIfAborted();
      const event = new Event("click", { cancelable: true });
      if (events.dispatchEvent(event)) await click();
    },
    dispose: async () => {},
  };
}
