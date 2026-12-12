import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import "./onboarding.css";
import { AppLockup } from "./app-lockup.js";
import { duoSummary, type OnboardingDetails, type OnboardingErrors, type OnboardingStep, type ServedOnboardingPort } from "./onboarding-model.js";
import { useDuoBrowser, useWaitStage } from "./onboarding-duo-model.js";
import { finishOnboarding, navigateOnboarding, submitCredentials, type Cancellation, type CredentialForms, type FormStep, type OnboardingContext, type SignInMessages, type Submission, type UnknownCancellation } from "./onboarding-actions.js";
import { CancelSignupDialog, CredentialsStep, DuoStep, InaccessibleOnboarding, ReadyStep, RefusedOnboarding, type SetupWindow } from "./onboarding-steps.js";

const EMPTY_FORMS: CredentialForms = { login: { firstName: "", lastName: "", email: "", password: "" }, signup: { firstName: "", lastName: "", email: "", password: "", ucpathUsername: "", ucpathPassword: "" } };

function useSubmission(operationId: string | undefined): Submission {
  const [submitting, setSubmitting] = useState(false);
  const busy = useRef(false);
  const submitted = useRef(0);
  const [completionUnknown, setCompletionUnknown] = useState(false);
  const setBusy = (value: boolean) => { busy.current = value; setSubmitting(value); };
  useEffect(() => { const lifetime = submitted; submitted.current++; setBusy(false); setCompletionUnknown(false); return () => { lifetime.current++; }; }, [operationId]);
  return { submitting, busy, submitted, setBusy, completionUnknown, setCompletionUnknown };
}

function useCancellation(port: ServedOnboardingPort) {
  const draft = port.onboarding;
  const currentDraft = useRef(draft?.operationId); currentDraft.current = draft?.operationId;
  const inFlight = useRef(false);
  const trigger = useRef<HTMLElement | null>(null);
  const unknown = useRef<UnknownCancellation | undefined>(undefined);
  const [target, setTarget] = useState<{ next: FormStep; operationId?: string; authority: object }>();
  const authority = port.authorityScope ?? port;
  const currentAuthority = useRef(authority); currentAuthority.current = authority;
  const open = target !== undefined && target.operationId === draft?.operationId && target.authority === authority;
  if (!open && target !== undefined) setTarget(undefined);
  const request = (next: FormStep, element: Element | null = document.activeElement) => {
    trigger.current = element instanceof HTMLElement ? element : null;
    setTarget({ next, ...(draft === undefined ? {} : { operationId: draft.operationId }), authority });
  };
  const cancellation: Cancellation = { inFlight, currentDraft, unknown, authority, currentAuthority, request };
  return { cancellation, trigger, target, setTarget, open };
}

function useSignInMessages(problem: string | undefined, signInProblem: string | undefined) {
  const [loginError, setLoginError] = useState("");
  const [dismissed, setDismissed] = useState<string>();
  const formError = loginError || (signInProblem !== dismissed ? signInProblem : undefined);
  const messages: SignInMessages = { setLoginError, setDismissed, clearError: () => { setLoginError(""); setDismissed(signInProblem); } };
  return { messages, formError, error: loginError || problem || formError };
}

function useResume(resumable: boolean, port: ServedOnboardingPort, onStep: (step: OnboardingStep) => void, messages: SignInMessages): boolean {
  const [resuming, setResuming] = useState(resumable);
  const resumeStarted = useRef(false);
  useEffect(() => {
    if (!resumable || resumeStarted.current) return;
    resumeStarted.current = true;
    void port.resume().then(result => { if (result.state !== "active") onStep("login"); },
      () => { messages.setLoginError(operatorFailureSentence("PROFILE_AUTHORITY_UNAVAILABLE")); onStep("login"); }).finally(() => setResuming(false));
  }, [resumable, port, onStep]);
  return resuming;
}

function useOnboardingFocus(step: OnboardingStep, submitting: boolean) {
  const heading = useRef<HTMLHeadingElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const focusPassword = useRef(false);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [step]);
  useEffect(() => {
    if (submitting || !focusPassword.current) return;
    focusPassword.current = false; form.current?.querySelector<HTMLInputElement>('[name="password"]')?.focus();
  }, [submitting]);
  return { heading, form, focusPassword };
}

function useCredentialForm(step: OnboardingStep, signInProblem: string | undefined, submission: Submission, messages: SignInMessages) {
  const [forms, setForms] = useState<CredentialForms>(EMPTY_FORMS);
  const [errors, setErrors] = useState<OnboardingErrors>({});
  const [ucpath, setUcpath] = useState(false);
  const previousStep = useRef(step);
  useLayoutEffect(() => {
    const previous = previousStep.current;
    if (previous === step) return;
    previousStep.current = step;
    submission.submitted.current++; submission.setBusy(false); setUcpath(false);
    if (previous === "login" || previous === "signup") setForms(current => ({ ...current, [previous]: { ...current[previous], password: "", ...(previous === "signup" ? { ucpathPassword: "" } : {}) } }));
    setErrors({}); messages.setLoginError(""); messages.setDismissed(signInProblem);
  }, [step, signInProblem]);
  return { forms, errors, form: { setForms, setErrors, ucpath, setUcpath } };
}

function useDuoWindow(step: OnboardingStep, port: ServedOnboardingPort) {
  const draft = port.onboarding;
  const browser = useDuoBrowser(draft?.operationId, port);
  const setupWindow: SetupWindow | undefined = port.unavailable && draft?.browser.state !== "failed" ? { state: "checking", generation: draft?.browser.generation ?? 0 } : draft?.browser;
  const opening = browser.status === "launching" || setupWindow?.state === "opening" || setupWindow?.state === "reopening";
  const waitingAttempt = draft?.methods.key.state === "pending" ? draft.methods.key.attemptId : undefined;
  const openingStage = useWaitStage(step === "duo" && opening ? `${draft?.operationId}:${setupWindow?.state}:${setupWindow?.generation}` : undefined);
  const stage = useWaitStage(step === "duo" && !opening && waitingAttempt !== undefined ? `${draft?.operationId}:${waitingAttempt}` : undefined);
  const waitTitle = waitingAttempt === undefined ? undefined : stage === "still" ? "Still waiting for Duo to add Security key" : "Waiting for Duo to add Security key";
  return { browser, setupWindow, opening, openingStage, waitTitle, reopen: setupWindow !== undefined && setupWindow.state !== "open" };
}

function stepTitle(step: OnboardingStep, signup: boolean, ucpathStep: boolean, keyAdded: boolean): string {
  if (step === "login") return "Log in to Relay";
  if (ucpathStep) return "UCPath login";
  if (signup) return "Create your profile";
  if (step === "ready") return "You’re all set";
  return keyAdded ? "Duo setup is complete" : "Set up Duo";
}

function stepDescription(port: ServedOnboardingPort, view: { step: OnboardingStep; signup: boolean; ucpathStep: boolean; keyAdded: boolean; resuming: boolean; failed: boolean }): string {
  const { step, signup, ucpathStep, keyAdded, resuming, failed } = view;
  const keyState = port.onboarding?.methods.key.state;
  if (step === "login") return resuming ? "Opening your workspace…" : "Open your workspace";
  if (ucpathStep) return "Add your UCPath credentials";
  if (signup) return "Add your details";
  if (step === "ready") return "Your profile is ready";
  if (keyAdded) return "Your security key is confirmed";
  if (keyState === "unknown") return "Relay could not confirm your security key. In Duo, remove any device you do not recognize, then start over.";
  if (keyState === "pending") return "Finish adding your security key in the setup browser.";
  if (keyState === "unavailable") return "Relay cannot verify your security key. Open the setup browser.";
  return failed ? "Could not show the setup browser. Reopen it." : "Add your security key";
}

function recoveryProved(port: ServedOnboardingPort, unknown: UnknownCancellation | undefined): boolean {
  const draft = port.onboarding;
  return !port.unavailable && draft !== undefined && unknown?.operationId === draft.operationId && unknown.profileId === draft.profileId && (port.readRevision ?? 0) > unknown.readRevision;
}

function inaccessible(step: OnboardingStep, detailsDone: boolean, keyAdded: boolean): boolean {
  return step === "duo" && !detailsDone || step === "ready" && (!detailsDone || !keyAdded);
}

function readyBlocked(gates: { detailsDone: boolean; keyAdded: boolean; submitting: boolean; completionUnknown: boolean; unavailable: boolean | undefined }): boolean {
  return !gates.detailsDone || !gates.keyAdded || gates.submitting || gates.completionUnknown || gates.unavailable === true;
}

export function Onboarding({ step, onStep, onDashboard, port, authenticated = false, problem, signInProblem, resumable = false }: {
  step: OnboardingStep; onStep: (step: OnboardingStep) => void; onDashboard: () => void; port: ServedOnboardingPort; authenticated?: boolean; problem?: string; signInProblem?: string;
  resumable?: boolean;
}) {
  const draft = port.onboarding;
  const formStep: FormStep = step === "login" ? "login" : "signup";
  const signup = step === "signup";
  const keyState = draft?.methods.key.state;
  const keyAdded = keyState === "complete";
  const detailsDone = draft !== undefined || authenticated;
  const submission = useSubmission(draft?.operationId);
  const { cancellation, trigger, target, setTarget, open: cancelOpen } = useCancellation(port);
  const { messages, formError, error } = useSignInMessages(problem, signInProblem);
  const resuming = useResume(resumable, port, onStep, messages);
  const { heading, form: formRef, focusPassword } = useOnboardingFocus(step, submission.submitting);
  const { forms, errors, form } = useCredentialForm(step, signInProblem, submission, messages);
  const duo = useDuoWindow(step, port);
  const details = forms[formStep];
  const context: OnboardingContext = { port, onStep, onDashboard, submission, messages, cancellation, form, formRef, focusPassword, details, formStep, signup, detailsDone, keyAdded };
  const { submitting, completionUnknown } = submission;
  const ucpathStep = signup && form.ucpath;
  const finishing = submitting && !cancellation.inFlight.current;
  const recoveryBlocked = completionUnknown && !recoveryProved(port, cancellation.unknown.current);
  if (inaccessible(step, detailsDone, keyAdded)) return <InaccessibleOnboarding onStart={() => onStep("signup")} />;
  if (port.refusal !== undefined) return <RefusedOnboarding refusal={port.refusal} />;
  const fieldContext = { details, errors, submitting, signup,
    onValue: (name: keyof OnboardingDetails, value: string) => {
      const next = { ...details, [name]: value }; form.setForms(current => ({ ...current, [formStep]: next })); messages.clearError();
      if (errors[name]) form.setErrors(current => ({ ...current, [name]: port.validate(signup ? "signup" : "login", next)[name] }));
    },
    onLeave: (name: keyof OnboardingDetails) => { if (details[name]) form.setErrors(current => ({ ...current, [name]: port.validate(signup ? "signup" : "login", details)[name] })); } };
  const finish = () => void finishOnboarding(context);
  const restoreFocus = () => { (trigger.current?.isConnected && !trigger.current.hasAttribute("disabled") ? trigger.current : heading.current)?.focus(); };
  return <div className="hub-onboarding">
    <a tabIndex={0} href="#onboarding-main" className="skip">Skip to content</a><div className="brand"><AppLockup /></div>
    <main id="onboarding-main" tabIndex={-1}><div className="auth-layout">
      <div className="stack"><header className="heading"><h1 ref={heading} tabIndex={-1} className="outline-none">{stepTitle(step, signup, ucpathStep, keyAdded)}</h1><p>{stepDescription(port, { step, signup, ucpathStep, keyAdded, resuming, failed: duo.browser.status === "error" })}</p></header>
        {(step === "login" || signup) ? <CredentialsStep form={fieldContext} formRef={formRef} view={{ ucpath: form.ucpath, unavailable: port.unavailable, problem, formError }}
          onSubmit={event => void submitCredentials(context, event)} onBack={() => { messages.clearError(); form.setUcpath(false); }} onSwitch={() => navigateOnboarding(context, signup ? "login" : "signup")} />
          : step === "duo" ? <DuoStep view={{ setupWindow: duo.setupWindow, opening: duo.opening, openingStage: duo.openingStage, waitTitle: duo.waitTitle, keyAdded }}
            state={{ keyState, summary: duoSummary({ key: keyAdded }, draft), error, unavailable: port.unavailable, draftMissing: draft === undefined, submitting, completionUnknown,
              cancelling: cancellation.inFlight.current, recoveryBlocked, finishing, reopen: duo.reopen }}
            actions={{ onCancel: element => cancellation.request("login", element), onOpen: reopen => void duo.browser.open(reopen), onFinish: finish }} />
          : <ReadyStep error={error} finishing={finishing} disabled={readyBlocked({ detailsDone, keyAdded, submitting, completionUnknown, unavailable: port.unavailable })} onFinish={finish} />}
      </div></div></main>
    <CancelSignupDialog open={cancelOpen} onDismiss={() => setTarget(undefined)} restoreFocus={restoreFocus} onConfirm={() => {
      if (!cancelOpen || target === undefined) return;
      const next = target.next; setTarget(undefined); void navigateOnboarding(context, next, true);
    }} />
  </div>;
}
