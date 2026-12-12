import type { Dispatch, FormEvent, RefObject, SetStateAction } from "react";
import { DashboardClientError } from "../../client/errors.js";
import { PROFILE_ONBOARDING_STATE } from "../../../models/profiles/public-profile.js";
import type { PublicProfileState } from "../../../models/profiles/public-profile.js";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import { profileFailureSentence, signInSentence, type OnboardingDetails, type OnboardingErrors, type OnboardingStep, type ServedOnboardingPort } from "./onboarding-model.js";

export type FormStep = "login" | "signup";
export type CredentialForms = Record<FormStep, OnboardingDetails>;
export type Submission = Readonly<{ submitting: boolean; busy: RefObject<boolean>; submitted: RefObject<number>; setBusy: (value: boolean) => void; completionUnknown: boolean; setCompletionUnknown: (value: boolean) => void }>;
export type SignInMessages = Readonly<{ setLoginError: (message: string) => void; setDismissed: (problem: string | undefined) => void; clearError: () => void }>;
export type UnknownCancellation = { operationId: string; profileId: string; readRevision: number };
export type Cancellation = Readonly<{ inFlight: RefObject<boolean>; currentDraft: RefObject<string | undefined>; unknown: RefObject<UnknownCancellation | undefined>;
  authority: object; currentAuthority: RefObject<object>; request: (next: FormStep, trigger?: Element | null) => void }>;
type CredentialForm = Readonly<{ setForms: Dispatch<SetStateAction<CredentialForms>>; setErrors: Dispatch<SetStateAction<OnboardingErrors>>; ucpath: boolean; setUcpath: (value: boolean) => void }>;
export type OnboardingContext = Readonly<{
  port: ServedOnboardingPort; onStep: (step: OnboardingStep) => void; onDashboard: () => void;
  submission: Submission; messages: SignInMessages; cancellation: Cancellation; form: CredentialForm;
  formRef: RefObject<HTMLFormElement | null>; focusPassword: RefObject<boolean>;
  details: OnboardingDetails; formStep: FormStep; signup: boolean; detailsDone: boolean; keyAdded: boolean;
}>;

async function cancelDraft(context: OnboardingContext, next: FormStep): Promise<void> {
  const { port, onStep, submission, messages, cancellation } = context;
  const draft = port.onboarding;
  if (draft === undefined) return;
  cancellation.inFlight.current = true;
  const request = ++submission.submitted.current; submission.setBusy(true); messages.clearError();
  try {
    const result = await port.cancel();
    if (cancellation.currentAuthority.current !== cancellation.authority) return;
    if (request !== submission.submitted.current && cancellation.currentDraft.current !== undefined) return;
    if (result.state === "signed-out") onStep(next);
    else messages.setLoginError(operatorFailureSentence(result.state === "refused" || result.state === "error" ? result.code : "PROFILE_TRANSITION_BLOCKED"));
  } catch {
    if (request === submission.submitted.current) {
      cancellation.unknown.current = { operationId: draft.operationId, profileId: draft.profileId, readRevision: port.readRevision ?? 0 };
      submission.setCompletionUnknown(true); messages.setLoginError(signInSentence("COMMAND_OUTCOME_UNCERTAIN"));
    }
  } finally { cancellation.inFlight.current = false; if (request === submission.submitted.current) submission.setBusy(false); }
}

export async function navigateOnboarding(context: OnboardingContext, next: OnboardingStep, confirmed = false): Promise<void> {
  const { port, onStep, submission, cancellation, detailsDone, keyAdded } = context;
  if (submission.busy.current || submission.completionUnknown || cancellation.inFlight.current) return;
  if (port.onboarding && (next === "signup" || next === "login")) {
    if (!confirmed) { cancellation.request(next); return; }
    await cancelDraft(context, next);
    return;
  }
  if (next === "duo" && !detailsDone || next === "ready" && !keyAdded) return;
  onStep(next);
}

export async function finishOnboarding({ port, onDashboard, submission, messages }: OnboardingContext): Promise<void> {
  if (submission.busy.current || submission.completionUnknown || port.onboarding?.step !== "ready") return;
  const request = ++submission.submitted.current; submission.setBusy(true); messages.clearError();
  try {
    const result = await port.complete();
    if (request !== submission.submitted.current) return;
    if (result.state === "active" && result.duoState === "ready") onDashboard();
    else messages.setLoginError(operatorFailureSentence(result.state === "refused" || result.state === "error" ? result.code : "PROFILE_LOGOUT_BLOCKED"));
  } catch { if (request === submission.submitted.current) { submission.setCompletionUnknown(true); messages.setLoginError(signInSentence("COMMAND_OUTCOME_UNCERTAIN")); } }
  finally { if (request === submission.submitted.current) submission.setBusy(false); }
}

function focusFirstError(formRef: OnboardingContext["formRef"], errors: OnboardingErrors): void {
  formRef.current?.querySelector<HTMLInputElement>(`[name="${Object.keys(errors)[0]}"]`)?.focus();
}

function advanceSignup({ port, details, form, messages, formRef }: OnboardingContext): void {
  const nextErrors = port.validate("signup", details);
  for (const key of ["ucpathUsername", "ucpathPassword"] as const) delete nextErrors[key];
  form.setErrors(nextErrors); messages.clearError();
  if (Object.values(nextErrors).some(Boolean)) { focusFirstError(formRef, nextErrors); return; }
  form.setUcpath(true);
}

function clearedPasswords(forms: CredentialForms, formStep: FormStep, signup: boolean): CredentialForms {
  return { ...forms, [formStep]: { ...forms[formStep], password: "", ...(signup ? { ucpathPassword: "" } : {}) } };
}

function applySubmitResult(context: OnboardingContext, result: PublicProfileState): void {
  const { onStep, onDashboard, messages, form, focusPassword, details, formStep, signup } = context;
  const clearIfUnchanged = () => form.setForms(current => current[formStep] === details ? clearedPasswords(current, formStep, signup) : current);
  if (result.state === PROFILE_ONBOARDING_STATE) { form.setForms(current => clearedPasswords(current, formStep, signup)); onStep(result.step); return; }
  if (result.state === "signed-out") { clearIfUnchanged(); onStep("login"); return; }
  if (result.state === "cancelling" || result.state === "refused" && result.code === "PROFILE_LOGOUT_BLOCKED") return;
  if (signup || result.state !== "active") {
    messages.setLoginError(result.state === "refused" || result.state === "error" ? profileFailureSentence(result) : operatorFailureSentence("PROFILE_LOGOUT_BLOCKED"));
    if (!signup) { form.setForms(current => ({ ...current, login: { ...current.login, password: "" } })); focusPassword.current = true; }
    return;
  }
  clearIfUnchanged();
  if (result.duoState === "ready") onDashboard(); else onStep("duo");
}

export async function submitCredentials(context: OnboardingContext, event: FormEvent<HTMLFormElement>): Promise<void> {
  event.preventDefault();
  const { port, submission, messages, form, formRef, details, signup } = context;
  if (submission.busy.current || port.unavailable) return;
  if (signup && !form.ucpath) { advanceSignup(context); return; }
  messages.clearError(); const nextErrors = port.validate(signup ? "signup" : "login", details); form.setErrors(nextErrors);
  if (Object.values(nextErrors).some(Boolean)) { focusFirstError(formRef, nextErrors); return; }
  const request = ++submission.submitted.current;
  submission.setBusy(true);
  try {
    const result = await port.submit(signup ? "signup" : "login", details);
    if (request !== submission.submitted.current) return;
    applySubmitResult(context, result);
  } catch (error) {
    if (request === submission.submitted.current) messages.setLoginError(operatorFailureSentence(error instanceof DashboardClientError && error.kind === "network" ? "PROFILE_CONNECTION_FAILED" : "PROFILE_AUTHORITY_UNAVAILABLE"));
  } finally { if (request === submission.submitted.current) { submission.setBusy(false); messages.setDismissed(undefined); } }
}
