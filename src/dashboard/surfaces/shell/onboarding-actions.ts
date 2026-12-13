import type { FormEvent } from "react";
import { DashboardClientError } from "../../client/errors.js";
import { PROFILE_ONBOARDING_STATE } from "../../../models/profiles/public-profile.js";
import type { PublicProfileState } from "../../../models/profiles/public-profile.js";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import { authoritySentence, profileFailureSentence, signInSentence, type OnboardingDetails, type OnboardingErrors, type OnboardingStep, type ServedOnboardingPort } from "./onboarding-model.js";
import { failedState, heldLogout } from "./onboarding-profile-state.js";
import { clearedPasswords, type Cancellation, type CredentialForm, type FormStep, type OnboardingFocus, type SignInMessages, type Submission } from "./onboarding-page-model.js";

export type PageScope = Readonly<{ port: ServedOnboardingPort; onStep: (step: OnboardingStep) => void; onDashboard: () => void; messages: SignInMessages; submission: Submission }>;

export function sessionActions({ port, onStep, onDashboard, messages, submission }: PageScope, cancellation: Cancellation) {
  const draft = port.onboarding;
  const { inFlight } = cancellation;
  const blocked = () => submission.busy.current || submission.completionUnknown;
  const refuse = (result: PublicProfileState, fallback: "PROFILE_TRANSITION_BLOCKED" | "PROFILE_LOGOUT_BLOCKED") =>
    messages.setLoginError(operatorFailureSentence(failedState(result) ? result.code : fallback));
  const uncertain = () => {
    submission.setCompletionUnknown(true);
    messages.setLoginError(signInSentence("COMMAND_OUTCOME_UNCERTAIN"));
  };
  const cancel = (next: FormStep, { operationId, profileId }: NonNullable<typeof draft>) => {
    inFlight.current = true;
    return submission.run(async current => {
      try {
        const result = await port.cancel();
        if (cancellation.replaced(current)) return;
        if (result.state === "signed-out") onStep(next);
        else refuse(result, "PROFILE_TRANSITION_BLOCKED");
      } finally { inFlight.current = false; }
    }, () => {
      cancellation.unknown.current = { operationId, profileId, readRevision: port.readRevision ?? 0 };
      uncertain();
    });
  };
  return {
    navigate: async (next: FormStep, confirmed = false): Promise<void> => {
      if (blocked() || inFlight.current) return;
      if (!draft) onStep(next);
      else if (confirmed) await cancel(next, draft);
      else cancellation.request(next);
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

function clearPasswords({ formStep, details, setForms }: CredentialForm, always: boolean) {
  setForms(current => always || current[formStep] === details ? clearedPasswords(current, formStep) : current);
}

function applyResult({ onStep, onDashboard, messages }: PageScope, form: CredentialForm, focus: OnboardingFocus, result: PublicProfileState) {
  const signup = form.formStep === "signup";
  if (result.state === PROFILE_ONBOARDING_STATE) {
    clearPasswords(form, true);
    onStep(result.step);
    return;
  }
  if (result.state === "signed-out") {
    clearPasswords(form, false);
    onStep("login");
    return;
  }
  if (heldLogout(result)) return;
  if (signup || result.state !== "active") {
    messages.setLoginError(failedState(result) ? profileFailureSentence(result) : operatorFailureSentence("PROFILE_LOGOUT_BLOCKED"));
    if (!signup) {
      clearPasswords(form, true);
      focus.focusPassword.current = true;
    }
    return;
  }
  clearPasswords(form, false);
  if (result.duoState === "ready") onDashboard();
  else onStep("duo");
}

export function credentialActions(scope: PageScope, form: CredentialForm, focus: OnboardingFocus) {
  const { port, messages, submission } = scope;
  const { formStep, details, errors, ucpath, setForms, setErrors, setUcpath } = form;
  const signup = formStep === "signup";
  const rejected = (next: OnboardingErrors): boolean => {
    setErrors(next);
    messages.clearError();
    if (!Object.values(next).some(Boolean)) return false;
    focus.form.current?.querySelector<HTMLInputElement>(`[name="${Object.keys(next)[0]}"]`)?.focus();
    return true;
  };
  const check = (name: keyof OnboardingDetails, value: OnboardingDetails) => setErrors(current => ({ ...current, [name]: port.validate(formStep, value)[name] }));
  return {
    back: () => {
      messages.clearError();
      setUcpath(false);
    },
    change: (name: keyof OnboardingDetails, value: string) => {
      const next = { ...details, [name]: value };
      setForms(current => ({ ...current, [formStep]: next }));
      messages.clearError();
      if (errors[name]) check(name, next);
    },
    leave: (name: keyof OnboardingDetails) => { if (details[name]) check(name, details); },
    submit: async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      if (submission.busy.current || port.unavailable) return;
      const next = port.validate(formStep, details);
      if (signup && !ucpath) {
        delete next.ucpathUsername;
        delete next.ucpathPassword;
        if (!rejected(next)) setUcpath(true);
        return;
      }
      if (rejected(next)) return;
      await submission.run(async current => {
        try {
          const result = await port.submit(formStep, details);
          if (current()) applyResult(scope, form, focus, result);
        } finally {
          if (current()) messages.setDismissed(undefined);
        }
      }, error => messages.setLoginError(error instanceof DashboardClientError && error.kind === "network" ? operatorFailureSentence("PROFILE_CONNECTION_FAILED") : authoritySentence()));
    },
  };
}
