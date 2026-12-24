import "./onboarding.css";
import type { OnboardingStep, ServedOnboardingPort } from "./onboarding-model.js";
import { useCancellation, useDuoWindow, useOnboardingFocus, useSignInMessages, useSubmission, type DuoWindow } from "./onboarding-page-model.js";
import { sessionActions } from "./onboarding-actions.js";
import { OnboardingSetup } from "./onboarding-setup.js";
import { CancelSignupDialog, DuoStep, InaccessibleOnboarding, OnboardingFrame, ReadyStep, RefusedOnboarding } from "./onboarding-steps.js";

function stepTitle(step: OnboardingStep, keyAdded: boolean): string {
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

type SignIn = Readonly<{ step: OnboardingStep; onCancelled: () => void; onDashboard: () => void; problem?: string; signInProblem?: string }>;

export function SetupScreen({ port, signIn }: { port: ServedOnboardingPort; signIn?: SignIn }) {
  return signIn === undefined ? <OnboardingSetup page="fast" port={port} /> : <Onboarding {...signIn} port={port} />;
}

export function Onboarding({ step, onCancelled, onDashboard, port, problem, signInProblem }: SignIn & { port: ServedOnboardingPort }) {
  const draft = port.onboarding;
  const keyAdded = draft?.methods.key.state === "complete";
  const messages = useSignInMessages(problem, signInProblem);
  const submission = useSubmission(draft?.operationId, messages);
  const cancellation = useCancellation(port);
  const focus = useOnboardingFocus(step, submission, cancellation);
  const duo = useDuoWindow(step, port);
  if (draft === undefined || step === "ready" && !keyAdded) return <InaccessibleOnboarding />;
  if (port.refusal !== undefined) return <RefusedOnboarding refusal={port.refusal} />;
  const page = { port, onCancelled, onDashboard, messages, submission };
  const { cancel, finish } = sessionActions(page, cancellation);
  const StepView = step === "duo" ? DuoStep : ReadyStep;
  return <OnboardingFrame><div className="auth-layout">
    <div className="stack"><header className="heading"><h1 ref={focus.heading} tabIndex={-1} className="outline-none">{stepTitle(step, keyAdded)}</h1><p>{step === "ready" ? "Your profile is ready" : duoDescription(port, duo)}</p></header>
      <StepView duo={duo} page={page} keyAdded={keyAdded} cancellation={cancellation} onFinish={() => void finish()} />
    </div></div>
    <CancelSignupDialog cancellation={cancellation} heading={focus.heading} onConfirm={() => void cancel()} />
  </OnboardingFrame>;
}
