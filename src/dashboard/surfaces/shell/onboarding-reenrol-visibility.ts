import type { DuoReenrolState } from "../../../models/profiles/public-profile.js";
import type { Account, ReenrolScope } from "./onboarding-reenrol-finish.js";
import { everySecond } from "./onboarding-session-model.js";

export function passiveDraft(account: Account | undefined, draft: DuoReenrolState | undefined): boolean {
  return account?.duoState === "ready" && draft?.step === "duo" && !draft.cancelOnly
    && draft.browser.state === "closed" && draft.browser.generation === 0
    && draft.methods.key.state === "idle" && draft.methods.key.attemptId === undefined;
}

export function createReenrolScope(input: Pick<ReenrolScope, "account" | "settle" | "client" | "operationId" | "profileId" | "cancelOnly" | "passive">): ReenrolScope {
  const scope: ReenrolScope = {
    ...input, pending: undefined, closing: false, status: "open", revision: 0, inFlightSteps: 0, counts: undefined,
    mounted: false, mountSetup: () => mountSetup(scope),
  };
  return scope;
}

function mountSetup(scope: ReenrolScope): () => void {
  scope.mounted = true;
  scope.visibilityChanged?.();
  return () => {
    scope.mounted = false;
    scope.visibilityChanged?.();
  };
}

export function watchSetup(scope: ReenrolScope, current: () => boolean, read: () => Promise<void>): () => void {
  const visible = () => scope.mounted && document.visibilityState === "visible";
  const passive = () => scope.passive && !scope.closing && scope.pending === undefined;
  let shown = visible(), reading = false, refresh = false;
  const blocked = () => reading || scope.closing || !current() || passive() && !visible();
  const tick = async () => {
    if (blocked()) return;
    if (refresh) {
      stop();
      stop = everySecond(blocked, tick);
      refresh = false;
    }
    reading = true;
    try {
      await read();
    } finally {
      reading = false;
      if (refresh && passive()) void tick();
      else refresh = false;
    }
  };
  let stop = everySecond(blocked, tick);
  const changed = () => {
    const next = visible();
    if (shown === next) return;
    shown = next;
    refresh = shown && passive();
    if (refresh) void tick();
    if (!shown && passive()) scope.revision++;
  };
  scope.visibilityChanged = changed;
  document.addEventListener("visibilitychange", changed);
  return () => {
    refresh = false;
    delete scope.visibilityChanged;
    document.removeEventListener("visibilitychange", changed);
    stop();
  };
}
