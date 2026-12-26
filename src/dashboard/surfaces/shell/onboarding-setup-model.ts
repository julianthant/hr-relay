import type { ProfileOnboardingState } from "../../../models/profiles/public-profile.js";
import { useCallback, useMemo, useRef, useState } from "react";
import { reenrolFailure, type DuoConfirmationScope, type ServedOnboardingPort } from "./onboarding-model.js";
import { useStillWaiting, type useServedDuoSetup } from "./onboarding-duo-model.js";
import { sameDraft } from "./onboarding-profile-state.js";

type Setup = ReturnType<typeof useServedDuoSetup>;

export function useAttemptWait(setup: Setup, draft: ProfileOnboardingState | undefined) {
  const attempt = setup.listening ? draft?.methods.key.attemptId ?? "key" : undefined;
  return useStillWaiting(attempt === undefined ? undefined : `${draft?.operationId}:${attempt}`);
}

export function useCloseReenrol(port: ServedOnboardingPort) {
  const [closing, setClosing] = useState<"complete" | "cancel">();
  const closeLatch = useRef(false);
  const [closeFailure, setCloseFailure] = useState<string>();
  const closeReenrol = async (action: "complete" | "cancel") => {
    if (closeLatch.current || port.reenrolSwitch?.switching || port.reenrolSwitch?.held) return;
    closeLatch.current = true;
    setClosing(action);
    setCloseFailure(undefined);
    try { await port[action](); }
    catch (error) {
      setCloseFailure(reenrolFailure(error));
    } finally {
      closeLatch.current = false;
      setClosing(undefined);
    }
  };
  return { closing, closeFailure, closeReenrol };
}

export function useReopen(port: ServedOnboardingPort) {
  const [reopening, setReopening] = useState(false);
  const [reopenFailure, setReopenFailure] = useState<string>();
  const openDuo = useRef<HTMLButtonElement>(null);
  const { authorityScope, onboarding } = port;
  const operationId = onboarding?.operationId, profileId = onboarding?.profileId;
  const lifetime = useMemo(() => ({
    authorityScope, operationId, profileId, focusReturn: undefined as HTMLButtonElement | undefined,
    request: undefined as AbortController | undefined,
  }), [authorityScope, operationId, profileId]);
  const [scope, setScope] = useState(lifetime);
  if (scope !== lifetime) {
    setScope(lifetime);
    setReopening(false);
    setReopenFailure(undefined);
  }
  const attachCeremony = useCallback((node: HTMLDivElement | null) => {
    if (node !== null) return;
    lifetime.request?.abort();
    lifetime.focusReturn = undefined;
  }, [lifetime]);
  const restoreFocus = useCallback((main: HTMLElement | null) => {
    if (reopening || main === null) return;
    const trigger = lifetime.focusReturn;
    lifetime.focusReturn = undefined;
    const target = openDuo.current;
    if (trigger === undefined || target === null || target.disabled) return;
    if (document.activeElement === trigger || document.activeElement === document.body) target.focus({ preventScroll: true });
  }, [lifetime, reopening]);
  const reopen = async (trigger: HTMLButtonElement) => {
    if (lifetime.request || onboarding === undefined) return;
    const request = new AbortController();
    lifetime.request = request;
    let ownsFocus = document.activeElement === trigger;
    document.addEventListener("focusin", () => { ownsFocus = false; }, { once: true, signal: request.signal });
    setReopening(true);
    setReopenFailure(undefined);
    try {
      const result = await port.reopenBrowser();
      if (!request.signal.aborted && ownsFocus && sameDraft(result, onboarding) && result.browser.state === "open") lifetime.focusReturn = trigger;
    } catch (error) {
      if (!request.signal.aborted) setReopenFailure(reenrolFailure(error));
    } finally {
      if (!request.signal.aborted) setReopening(false);
      request.abort();
      lifetime.request = undefined;
    }
  };
  return { reopening, reopenFailure, reopen, openDuo, attachCeremony, restoreFocus };
}

export function useConfirmation(setup: Setup) {
  const [confirmation, setConfirmation] = useState<DuoConfirmationScope>();
  const trigger = useRef<HTMLButtonElement>(null);
  const show = (scope: DuoConfirmationScope, button: HTMLButtonElement) => {
    trigger.current = button;
    setConfirmation(scope);
  };
  const restore = (event: Event) => {
    event.preventDefault();
    const button = trigger.current;
    const heading = document.querySelector<HTMLElement>("#setup-main h1");
    (button?.isConnected && !button.disabled ? button : heading)?.focus();
  };
  const confirming = confirmation !== undefined && setup.matchesConfirmation(confirmation);
  if (confirmation !== undefined && !confirming) {
    trigger.current = null;
    setConfirmation(undefined);
  }
  const dismiss = () => {
    if (confirmation !== undefined) setup.dismissConfirmation(confirmation);
    setConfirmation(undefined);
  };
  const confirm = () => {
    if (confirmation !== undefined) setup.confirm(confirmation);
    dismiss();
  };
  return { confirming, show, restore, dismiss, confirm, enabled: confirming && setup.observed };
}
