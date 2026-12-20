import type { PublicProfileState } from "../../../models/profiles/public-profile.js";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import { signInSentence, type ServedOnboardingPort } from "./onboarding-model.js";
import { failedState } from "./onboarding-profile-state.js";
import { type Cancellation, type SignInMessages, type Submission } from "./onboarding-page-model.js";

export type PageScope = Readonly<{ port: ServedOnboardingPort; onCancelled: () => void; onDashboard: () => void; messages: SignInMessages; submission: Submission }>;

export function sessionActions({ port, onCancelled, onDashboard, messages, submission }: PageScope, cancellation: Cancellation) {
  const draft = port.onboarding;
  const { inFlight } = cancellation;
  const blocked = () => submission.busy.current || submission.completionUnknown;
  const refuse = (result: PublicProfileState, fallback: "PROFILE_TRANSITION_BLOCKED" | "PROFILE_LOGOUT_BLOCKED") =>
    messages.setLoginError(operatorFailureSentence(failedState(result) ? result.code : fallback));
  const uncertain = () => {
    submission.setCompletionUnknown(true);
    messages.setLoginError(signInSentence("COMMAND_OUTCOME_UNCERTAIN"));
  };
  const cancel = ({ operationId, profileId }: NonNullable<typeof draft>) => {
    inFlight.current = true;
    return submission.run(async current => {
      try {
        const result = await port.cancel();
        if (cancellation.replaced(current)) return;
        if (result.state === "signed-out") onCancelled();
        else refuse(result, "PROFILE_TRANSITION_BLOCKED");
      } finally { inFlight.current = false; }
    }, () => {
      cancellation.unknown.current = { operationId, profileId, readRevision: port.readRevision ?? 0 };
      uncertain();
    });
  };
  return {
    cancel: async (): Promise<void> => {
      if (blocked() || inFlight.current || !draft) return;
      await cancel(draft);
    },
    finish: async (): Promise<void> => {
      if (blocked() || draft?.step !== "ready") return;
      await submission.run(async current => {
        const result = await port.complete();
        if (!current()) return;
        if (result.state === "active" && result.duoState === "ready") onDashboard();
        else refuse(result, "PROFILE_LOGOUT_BLOCKED");
      }, uncertain);
    },
  };
}
