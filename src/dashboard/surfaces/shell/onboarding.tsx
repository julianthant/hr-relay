import "./onboarding.css";
import type { OnboardingStep, ServedOnboardingPort } from "./onboarding-model.js";
import { useCancellation, useCredentialForm, useDuoWindow, useOnboardingFocus, useResume, useSignInMessages, useSubmission, type DuoWindow } from "./onboarding-page-model.js";
import { credentialActions, sessionActions } from "./onboarding-actions.js";
import { CancelSignupDialog, CredentialsStep, DuoStep, InaccessibleOnboarding, OnboardingFrame, ReadyStep, RefusedOnboarding } from "./onboarding-steps.js";

function stepTitle(step: OnboardingStep, ucpathStep: boolean, keyAdded: boolean): string {
  if (step === "login") return "Log in to Relay";
  if (ucpathStep) return "UCPath login";
  if (step === "signup") return "Create your profile";
  if (step === "ready") return "You’re all set";
  return keyAdded ? "Duo setup is complete" : "Set up Duo";
}

function duoDescription(port: ServedOnboardingPort, { browser }: DuoWindow): string {
  const keyState = port.onboarding?.methods.key.state;
  if (keyState === "complete") return "Your security key is confirmed";
  if (keyState === "unknown") return "Relay could not confirm your security key. In Duo, remove any device you do not recognize, then start over.";
  if (keyState === "pending") return "Finish adding your security key in the setup browser.";
  if (keyState === "unavailable") return "Relay cannot verify your security key. Open the setup browser.";
  return browser.status === "error" ? "Could not show the setup browser. Reopen it." : "Add your security key";
}

export function Onboarding({ step, onStep, onDashboard, port, authenticated = false, problem, signInProblem, resumable = false }: {
  step: OnboardingStep; onStep: (step: OnboardingStep) => void; onDashboard: () => void; port: ServedOnboardingPort; authenticated?: boolean; problem?: string; signInProblem?: string;
  resumable?: boolean;
}) {
  const draft = port.onboarding;
  const keyAdded = draft?.methods.key.state === "complete";
  const detailsDone = draft !== undefined || authenticated;
  const messages = useSignInMessages(problem, signInProblem);
  const submission = useSubmission(draft?.operationId, messages);
  const cancellation = useCancellation(port);
  const resuming = useResume(resumable, port, onStep, messages);
  const focus = useOnboardingFocus(step, submission.submitting);
  const form = useCredentialForm(step, signInProblem, submission, messages);
  const duo = useDuoWindow(step, port);
  if ((step === "duo" || step === "ready") && !detailsDone || step === "ready" && !keyAdded) return <InaccessibleOnboarding onStart={() => onStep("signup")} />;
  if (port.refusal !== undefined) return <RefusedOnboarding refusal={port.refusal} />;
  const page = { port, onStep, onDashboard, messages, submission };
  const { navigate, finish } = sessionActions(page, cancellation);
  const { trigger, target, dismiss } = cancellation;
  const ucpathStep = step === "signup" && form.ucpath;
  const onFinish = () => void finish();
  const stepView = () => {
    if (step === "login" || step === "signup") return <CredentialsStep page={page} form={form} actions={credentialActions(page, form, focus)} formRef={focus.form} problem={problem} onSwitch={navigate} />;
    if (step === "duo") return <DuoStep duo={duo} page={page} keyAdded={keyAdded} cancellation={cancellation} onFinish={onFinish} />;
    const { submitting, completionUnknown } = submission;
    return <ReadyStep error={messages.error} finishing={submitting && !cancellation.inFlight.current} disabled={submitting || completionUnknown || port.unavailable} onFinish={onFinish} />;
  };
  const description = () => {
    if (step === "login") return resuming ? "Opening your workspace…" : "Open your workspace";
    if (step === "signup") return ucpathStep ? "Add your UCPath credentials" : "Add your details";
    return step === "ready" ? "Your profile is ready" : duoDescription(port, duo);
  };
  return <OnboardingFrame><div className="auth-layout">
    <div className="stack"><header className="heading"><h1 ref={focus.heading} tabIndex={-1} className="outline-none">{stepTitle(step, ucpathStep, keyAdded)}</h1><p>{description()}</p></header>
      {stepView()}
    </div></div>
    <CancelSignupDialog open={cancellation.open} onDismiss={dismiss} onConfirm={() => {
      if (!cancellation.open || target === undefined) return;
      dismiss(); void navigate(target.next, true);
    }} restoreFocus={() => { (trigger.current?.isConnected && !trigger.current.hasAttribute("disabled") ? trigger.current : focus.heading.current)?.focus(); }} />
  </OnboardingFrame>;
}
