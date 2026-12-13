import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ProfileOnboardingBrowser } from "../../../models/profiles/public-profile.js";
import { authoritySentence, type OnboardingDetails, type OnboardingErrors, type OnboardingStep, type ServedOnboardingPort } from "./onboarding-model.js";
import { useDuoBrowser, useStillWaiting } from "./onboarding-duo-model.js";

export type FormStep = "login" | "signup";
type CredentialForms = Record<FormStep, OnboardingDetails>;
type SetupWindow = ProfileOnboardingBrowser | { state: "checking"; generation: number };
type UnknownCancellation = { operationId: string; profileId: string; readRevision: number };
export type SignInMessages = ReturnType<typeof useSignInMessages>;
export type Submission = ReturnType<typeof useSubmission>;
export type Cancellation = ReturnType<typeof useCancellation>;
export type OnboardingFocus = ReturnType<typeof useOnboardingFocus>;
export type CredentialForm = ReturnType<typeof useCredentialForm>;
export type DuoWindow = ReturnType<typeof useDuoWindow>;

const EMPTY_DETAILS: OnboardingDetails = { firstName: "", lastName: "", email: "", password: "" };

export const clearedPasswords = (forms: CredentialForms, formStep: FormStep): CredentialForms =>
  ({ ...forms, [formStep]: { ...forms[formStep], password: "", ...(formStep === "signup" ? { ucpathPassword: "" } : {}) } });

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
  const trigger = useRef<HTMLElement | null>(null);
  const unknown = useRef<UnknownCancellation | undefined>(undefined);
  const [target, setTarget] = useState<{ next: FormStep; operationId: string | undefined; authority: object }>();
  const authority = port.authorityScope ?? port;
  const currentAuthority = useRef(authority);
  currentAuthority.current = authority;
  const open = target !== undefined && target.operationId === draft?.operationId && target.authority === authority;
  if (!open && target !== undefined) setTarget(undefined);
  return { inFlight, unknown, trigger, open, target,
    replaced: (current: () => boolean) => currentAuthority.current !== authority || !current() && currentDraft.current !== undefined,
    dismiss: () => setTarget(undefined),
    request: (next: FormStep, element: Element | null = document.activeElement) => {
      trigger.current = element instanceof HTMLElement ? element : null;
      setTarget({ next, operationId: draft?.operationId, authority });
    } };
}

export function useResume(resumable: boolean, port: ServedOnboardingPort, onStep: (step: OnboardingStep) => void, { setLoginError }: SignInMessages): boolean {
  const [resuming, setResuming] = useState(resumable);
  const resumeStarted = useRef(false);
  useEffect(() => {
    if (!resumable || resumeStarted.current) return;
    resumeStarted.current = true;
    void port.resume().then(result => { if (result.state !== "active") onStep("login"); },
      () => {
        setLoginError(authoritySentence());
        onStep("login");
      }).finally(() => setResuming(false));
  }, [resumable, port, onStep, setLoginError]);
  return resuming;
}

export function useOnboardingFocus(step: OnboardingStep, submitting: boolean) {
  const heading = useRef<HTMLHeadingElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const focusPassword = useRef(false);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [step]);
  useEffect(() => {
    if (submitting || !focusPassword.current) return;
    focusPassword.current = false;
    form.current?.querySelector<HTMLInputElement>('[name="password"]')?.focus();
  }, [submitting]);
  return { heading, form, focusPassword };
}

export function useCredentialForm(step: OnboardingStep, signInProblem: string | undefined, submission: Submission, { setLoginError, setDismissed }: SignInMessages) {
  const [forms, setForms] = useState<CredentialForms>({ login: EMPTY_DETAILS, signup: { ...EMPTY_DETAILS, ucpathUsername: "", ucpathPassword: "" } });
  const [errors, setErrors] = useState<OnboardingErrors>({});
  const [ucpath, setUcpath] = useState(false);
  const previousStep = useRef(step);
  useLayoutEffect(() => {
    const previous = previousStep.current;
    if (previous === step) return;
    previousStep.current = step;
    submission.reset();
    setUcpath(false);
    if (previous === "login" || previous === "signup") setForms(current => clearedPasswords(current, previous));
    setErrors({});
    setLoginError("");
    setDismissed(signInProblem);
  }, [step, signInProblem, submission, setLoginError, setDismissed]);
  const formStep: FormStep = step === "login" ? "login" : "signup";
  return { formStep, details: forms[formStep], errors, ucpath, setForms, setErrors, setUcpath };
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
