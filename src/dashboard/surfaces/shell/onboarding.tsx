import "./onboarding.css";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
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
  if (duo.setupWindow?.state === "failed") return operatorFailureSentence(duo.setupWindow.code);
  if (port.unavailable) return "Could not read the setup status, retrying";
  if (submission.submitting) return "Waiting for Relay…";
  if (duo.stillOpening) return "Still opening setup window…";
  if (duo.opening) return duo.setupWindow?.state === "reopening" ? "Reopening setup window…" : "Opening setup window…";
  if (duo.waiting && duo.setupWindow?.state === "open" && duo.browser.status !== "error") {
    return duo.stillWaiting ? "Still waiting for Duo to add Security key" : "Waiting for Duo to add Security key";
  }
  return nextAction(port, duo);
}

function nextAction(port: ServedOnboardingPort, duo: ReturnType<typeof useDuoWindow>) {
  const state = port.onboarding?.methods.key.state;
  if (state === "complete") return "Finish setup in Relay";
  if (duo.setupWindow?.state !== "open") return "Select Reopen to continue setup";
  if (duo.browser.status === "error") return "Select Show window to try again";
  return state && duoNextStep[state];
}

function Instruction({ page: { submission, messages, port }, duo, cancellation }: Pick<Parameters<typeof DuoStep>[0], "page" | "duo" | "cancellation">) {
  const error = submission.completionUnknown || !port.unavailable ? messages.error : undefined;
  const failed = error || port.unavailable || duo.browser.status === "error" || duo.setupWindow?.state === "failed" || port.onboarding?.methods.key.state === "unknown";
  const next = error || instruction(port, duo, submission);
  return <p role={failed ? "alert" : "status"} className={failed ? "form-error" : undefined}>
    {submission.completionUnknown ? <span ref={cancellation.recovery} tabIndex={-1}>{next}</span> : next}
  </p>;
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
  const StepView = step === "duo" ? DuoStep : ReadyStep;
  return <OnboardingFrame><div className="auth-layout">
    <div className="stack"><header className="heading"><h1 ref={focus.heading} tabIndex={-1} className="outline-none">{stepTitle(step, keyAdded)}</h1>
      {step === "duo" && <Instruction page={page} duo={duo} cancellation={cancellation} />}
    </header>
      <StepView duo={duo} page={page} keyAdded={keyAdded} cancellation={cancellation} onFinish={() => void finish()} />
    </div></div>
    <CancelSignupDialog cancellation={cancellation} heading={focus.heading} onConfirm={() => void cancel()} />
  </OnboardingFrame>;
}
