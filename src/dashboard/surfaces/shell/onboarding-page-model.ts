import { useEffect, useRef, useState } from "react";
import type { ProfileOnboardingBrowser } from "../../../models/profiles/public-profile.js";
import type { OnboardingStep, ServedOnboardingPort } from "./onboarding-model.js";
import { useDuoBrowser, useStillWaiting } from "./onboarding-duo-model.js";

type SetupWindow = ProfileOnboardingBrowser | { state: "checking"; generation: number };
type UnknownCancellation = { operationId: string; profileId: string; readRevision: number };
export type SignInMessages = ReturnType<typeof useSignInMessages>;
export type Submission = ReturnType<typeof useSubmission>;
export type Cancellation = ReturnType<typeof useCancellation>;
export type OnboardingFocus = ReturnType<typeof useOnboardingFocus>;
export type DuoWindow = ReturnType<typeof useDuoWindow>;

export function useSignInMessages(problem: string | undefined, signInProblem: string | undefined) {
  const [loginError, setLoginError] = useState("");
  const [dismissed, setDismissed] = useState<string>();
  const formError = loginError || (signInProblem !== dismissed ? signInProblem : undefined);
  return { setLoginError, setDismissed, formError, error: loginError || problem || formError,
    clearError: () => {
      setLoginError("");
      setDismissed(signInProblem);
    } };
}

export function useSubmission(operationId: string | undefined, { clearError }: SignInMessages) {
  const [submitting, setSubmitting] = useState(false);
  const busy = useRef(false);
  const submitted = useRef(0);
  const [completionUnknown, setCompletionUnknown] = useState(false);
  const setBusy = (value: boolean) => {
    busy.current = value;
    setSubmitting(value);
  };
  useEffect(() => {
    const lifetime = submitted;
    submitted.current++;
    setBusy(false);
    setCompletionUnknown(false);
    return () => {
      lifetime.current++;
    };
  }, [operationId]);
  return { submitting, busy, completionUnknown, setCompletionUnknown,
    reset: () => {
      submitted.current++;
      setBusy(false);
    },
    run: async (work: (current: () => boolean) => Promise<void>, failed: (error: unknown) => void) => {
      const request = ++submitted.current, current = () => request === submitted.current;
      setBusy(true);
      clearError();
      try { await work(current); } catch (error) { if (current()) failed(error); } finally { if (current()) setBusy(false); }
    } };
}

export function useCancellation(port: ServedOnboardingPort) {
  const draft = port.onboarding;
  const currentDraft = useRef(draft?.operationId);
  currentDraft.current = draft?.operationId;
  const inFlight = useRef(false);
  const recovery = useRef<HTMLParagraphElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const unknown = useRef<UnknownCancellation | undefined>(undefined);
  const [target, setTarget] = useState<{ operationId: string | undefined; authority: object }>();
  const authority = port.authorityScope ?? port;
  const currentAuthority = useRef(authority);
  currentAuthority.current = authority;
  const open = target !== undefined && target.operationId === draft?.operationId && target.authority === authority;
  if (!open && target !== undefined) setTarget(undefined);
  return { inFlight, unknown, recovery, trigger, open,
    replaced: (current: () => boolean) => currentAuthority.current !== authority || !current() && currentDraft.current !== undefined,
    dismiss: () => setTarget(undefined),
    request: (element: Element) => {
      trigger.current = element instanceof HTMLElement ? element : null;
      setTarget({ operationId: draft?.operationId, authority });
    } };
}

export function useOnboardingFocus(step: OnboardingStep, { completionUnknown }: Submission, { recovery }: Cancellation) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [step]);
  useEffect(() => {
    if (completionUnknown) recovery.current?.focus();
  }, [completionUnknown, recovery]);
  return { heading };
}

function currentWindow({ unavailable, onboarding }: ServedOnboardingPort): SetupWindow | undefined {
  const browser = onboarding?.browser;
  return unavailable && browser?.state !== "failed" ? { state: "checking", generation: browser?.generation ?? 0 } : browser;
}

export function useDuoWindow(step: OnboardingStep, port: ServedOnboardingPort) {
  const { operationId, methods } = port.onboarding ?? {};
  const browser = useDuoBrowser(operationId, port);
  const setupWindow = currentWindow(port), state = setupWindow?.state;
  const opening = browser.status === "launching" || state === "opening" || state === "reopening";
  const attempt = methods?.key.state === "pending" ? methods.key.attemptId : undefined;
  const stillOpening = useStillWaiting(step === "duo" && opening ? `${operationId}:${state}:${setupWindow?.generation}` : undefined);
  const stillWaiting = useStillWaiting(step === "duo" && !opening && attempt !== undefined ? `${operationId}:${attempt}` : undefined);
  return { browser, setupWindow, opening, stillOpening, stillWaiting, waiting: attempt !== undefined };
}
