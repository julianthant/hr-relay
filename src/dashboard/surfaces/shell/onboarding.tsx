import "./onboarding.css";
import { duoNextStep, type OnboardingStep, type ServedOnboardingPort } from "./onboarding-model.js";
import { useCancellation, useDuoWindow, useOnboardingFocus, useSignInMessages, useSubmission } from "./onboarding-page-model.js";
import { sessionActions } from "./onboarding-actions.js";
import { OnboardingSetup } from "./onboarding-setup.js";
import { CancelSignupDialog, DuoStep, InaccessibleOnboarding, OnboardingFrame, ReadyStep, RefusedOnboarding } from "./onboarding-steps.js";

function stepTitle(step: OnboardingStep, keyAdded: boolean): string {
  if (step === "ready") return "You’re all set";
  return keyAdded ? "Security key added" : "Set up Duo";
}

type SignIn = Readonly<{ step: OnboardingStep; onDashboard: () => void; problem?: string; signInProblem?: string }>;

function instruction(port: ServedOnboardingPort, duo: ReturnType<typeof useDuoWindow>, submission: ReturnType<typeof useSubmission>) {
  if (submission.completionUnknown || submission.submitting || duo.opening) return;
  if (port.unavailable) return "Could not read the setup status, retrying";
  const state = port.onboarding?.methods.key.state;
  if (state === "complete") return "Finish setup in Relay";
  if (duo.setupWindow?.state !== "open") return "Select Reopen to continue setup";
  if (duo.browser.status === "error") return "Select Show window to try again";
  return state && duoNextStep[state];
}

export function SetupScreen({ port, signIn }: { port: ServedOnboardingPort; signIn?: SignIn }) {
  return signIn === undefined ? <OnboardingSetup page="fast" port={port} /> : <Onboarding {...signIn} port={port} />;
}

export function Onboarding({ step, onDashboard, port, problem, signInProblem }: SignIn & { port: ServedOnboardingPort }) {
  const draft = port.onboarding;
  const keyAdded = draft?.methods.key.state === "complete";
  const messages = useSignInMessages(problem, signInProblem);
  const submission = useSubmission(draft?.operationId, messages);
  const cancellation = useCancellation(port);
  const focus = useOnboardingFocus(step, submission, cancellation);
  const duo = useDuoWindow(step, port);
  if (draft === undefined || step === "ready" && !keyAdded) return <InaccessibleOnboarding />;
  if (port.refusal !== undefined) return <RefusedOnboarding refusal={port.refusal} />;
  const page = { port, onDashboard, messages, submission };
  const { cancel, finish } = sessionActions(page, cancellation);
  const next = step === "duo" && instruction(port, duo, submission);
  const StepView = step === "duo" ? DuoStep : ReadyStep;
  return <OnboardingFrame><div className="auth-layout">
    <div className="stack"><header className="heading"><h1 ref={focus.heading} tabIndex={-1} className="outline-none">{stepTitle(step, keyAdded)}</h1>
      {next && <p>{next}</p>}
    </header>
      <StepView duo={duo} page={page} keyAdded={keyAdded} cancellation={cancellation} onFinish={() => void finish()} />
    </div></div>
    <CancelSignupDialog cancellation={cancellation} heading={focus.heading} onConfirm={() => void cancel()} />
  </OnboardingFrame>;
}
