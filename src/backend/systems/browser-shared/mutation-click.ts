import type { ElementHandle, JSHandle, Locator } from "playwright";
import type { MutationCapability } from "../../../models/ui/driver.js";
import { remainingMutationProbeMs } from "../../../workflow-kit/mutation-capability.js";

type Control = ElementHandle<HTMLElement | SVGElement>;
type Dispatch = "accepted" | "expired" | "unobserved" | "refused";
type Owner = { accepts: (control: Element) => boolean };
type ClickOptions = { timeout?: number | undefined; actionSignal?: AbortSignal; owner?: JSHandle<Owner> | undefined };

function guardCommit(control: Element, binding: number | { expiresAt: number; owner: Owner }) {
  const { expiresAt, owner } = typeof binding === "number" ? { expiresAt: binding, owner: undefined } : binding;
  const view = control.ownerDocument.defaultView;
  if (!view) throw new Error("commit control has no active window");
  const verdict = Promise.withResolvers<Dispatch>();
  const listen = new AbortController();
  let pending = true;
  const commit = {
    now() {
      return new Event("click").timeStamp;
    },
    refuse(event: Event) {
      event.preventDefault();
      event.stopImmediatePropagation();
      verdict.resolve("refused");
    },
    expire() {
      pending = false;
      verdict.resolve("expired");
    },
  };
  const timer = view.setTimeout(() => commit.expire(), Math.max(0, expiresAt - commit.now()));
  view.addEventListener("click", event => {
    const targeted = event.composedPath().includes(control);
    if (!targeted && !owner) return;
    if (pending && owner) {
      try {
        pending = false;
        pending = targeted && owner.accepts(control);
      } finally {
        if (!pending) commit.refuse(event);
      }
    }
    if (pending && !(commit.now() < expiresAt)) commit.expire();
    if (pending && event.isTrusted) {
      pending = false;
      view.clearTimeout(timer);
      verdict.resolve("accepted");
    } else {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, { capture: true, signal: listen.signal });
  return {
    verdict: verdict.promise,
    stop() { listen.abort(); view.clearTimeout(timer); verdict.resolve("unobserved"); },
  };
}

async function guardedClick(
  capability: MutationCapability, control: Control, { timeout, actionSignal, owner }: ClickOptions,
): Promise<void> {
  actionSignal?.throwIfAborted();
  const sampledAt = await control.evaluate(() => new Event("click").timeStamp);
  if (!Number.isFinite(sampledAt)) throw new Error("commit control has no valid browser timestamp");
  const expiresAt = Math.floor(sampledAt) + remainingMutationProbeMs(capability) - 1;
  actionSignal?.throwIfAborted();
  const guard = await control.evaluateHandle(guardCommit, owner ? { expiresAt, owner } : expiresAt);
  const cancel = new AbortController();
  let dispatch: Dispatch | undefined;
  const verdict = guard.evaluate(state => state.verdict).then(result => {
    dispatch = result;
    if (result === "expired") cancel.abort();
  }, (error: unknown) => { cancel.abort(); throw error; });
  async function click() {
    let clickFailure: { error: unknown } | undefined;
    try {
      remainingMutationProbeMs(capability);
      const signal = actionSignal ? AbortSignal.any([actionSignal, cancel.signal]) : cancel.signal;
      signal.throwIfAborted();
      await control.click({ timeout, signal });
    } catch (error) {
      clickFailure = { error };
    }
    try {
      await guard.evaluate(state => state.stop());
    } catch (error) {
      if (dispatch !== "accepted" || !(error instanceof Error)
        || !/Execution context was destroyed|Cannot find context with specified id/u.test(error.message)) throw error;
    }
    if (clickFailure !== undefined) throw clickFailure.error;
  }
  try {
    const [action, observation] = await Promise.allSettled([click(), verdict]);
    if (observation.status === "rejected") throw observation.reason;
    if (dispatch === "refused") throw new Error("Review the active checklist before saving.");
    if (dispatch === "expired") throw new Error("probe deadline expired before the commit click was dispatched");
    if (action.status === "rejected") throw action.reason;
    if (dispatch !== "accepted") throw new Error("commit click dispatch was not observed");
  } finally {
    await guard.dispose();
  }
}

export async function clickWithMutationCapability(
  capability: MutationCapability,
  target: Locator | Control,
  timeout?: number,
  owner?: JSHandle<Owner>,
): Promise<void> {
  const remaining = remainingMutationProbeMs(capability);
  if (!("elementHandle" in target)) return guardedClick(capability, target, { timeout, owner });
  const finished = new AbortController();
  const lifetime = target.page().waitForEvent("close", { timeout, signal: finished.signal }).then(() => {
    throw new Error("page closed during the commit click");
  });
  const click = async () => {
    const signal = AbortSignal.any([finished.signal, AbortSignal.timeout(remaining)]);
    const control = await target.elementHandle({ timeout: 0, signal });
    try {
      await guardedClick(capability, control, { timeout: 0, actionSignal: finished.signal, owner });
    } finally {
      await control.dispose();
    }
  };
  const operation = click();
  try {
    await Promise.race([lifetime, operation]);
  } finally {
    finished.abort();
    await Promise.allSettled([operation, lifetime]);
  }
}
