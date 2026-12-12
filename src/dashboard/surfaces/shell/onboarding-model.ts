import { PROFILE_ONBOARDING_STATE } from "../../../models/profiles/public-profile.js";
import type { DashboardClient } from "../../client/index.js";
import type { ConfirmProfileOnboardingDuoRequest, ProfileBusyCounts, ProfileOnboardingState, ProfileOnboardingMethod, PublicProfileState } from "../../../models/profiles/public-profile.js";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";

export type OnboardingStep = "login" | "signup" | "duo" | "ready";
export type OnboardingDetails = { firstName: string; lastName: string; email: string; password: string; ucpathUsername?: string; ucpathPassword?: string };
export type OnboardingErrors = Partial<Record<keyof OnboardingDetails, string>>;
type DuoMethods = { key: boolean };
export type DuoConfirmationScope = Readonly<Pick<ConfirmProfileOnboardingDuoRequest, "operationId" | "method" | "attemptId"> & {
  profileId: ProfileOnboardingState["profileId"]; generation: number; authorityScope: object | undefined;
}>;

export interface ServedOnboardingPort {
  readonly onboarding?: ProfileOnboardingState;
  readonly unavailable?: boolean;
  readonly reenrol?: true;
  readonly reenrolSwitch?: { readonly waiting: boolean; readonly switching: boolean; readonly feedback?: string | undefined };
  readonly authorityScope?: object;
  readonly readRevision?: number;
  readonly refusal?: Extract<PublicProfileState, { state: "refused" }>["code"];
  complete(): Promise<PublicProfileState>;
  cancel(): Promise<PublicProfileState>;
  cancelDuo(method: ProfileOnboardingMethod, attemptId: string): Promise<PublicProfileState>;
  showBrowser(): Promise<PublicProfileState>;
  reopenBrowser(): Promise<PublicProfileState>;
  openPortal(): Promise<PublicProfileState>;
  start(method: ProfileOnboardingMethod): Promise<PublicProfileState>;
  confirmDuo(scope: DuoConfirmationScope): Promise<PublicProfileState>;
  resume(): Promise<PublicProfileState>;
  validate(this: void, step: "login" | "signup", details: OnboardingDetails): OnboardingErrors;
  submit(step: "login" | "signup", details: OnboardingDetails): Promise<PublicProfileState>;
}

type FailedProfileState = Extract<PublicProfileState, { state: "refused" | "error" }>;
export const failedState = (state: PublicProfileState): state is FailedProfileState => state.state === "refused" || state.state === "error";
export const scopeReplaced = (): Error => new Error("ONBOARDING_SCOPE_REPLACED");
export const draftRequired = (): Error => new Error("ONBOARDING_DRAFT_REQUIRED");

export function validateOnboarding(step: "login" | "signup", details: OnboardingDetails): OnboardingErrors {
    const errors: OnboardingErrors = {};
    if (step === "signup") {
      if (!details.firstName.trim()) errors.firstName = "Enter your first name.";
      if (!details.lastName.trim()) errors.lastName = "Enter your last name.";
      if (!details.ucpathUsername?.trim()) errors.ucpathUsername = "Enter your UCPath username.";
      if (!details.ucpathPassword) errors.ucpathPassword = "Enter your UCPath password.";
    }
    if (!details.email.trim()) errors.email = "Enter your work email.";
    else if (!/^[^\s@]+@ucsd\.edu$/iu.test(details.email.trim())) errors.email = "Use your @ucsd.edu email.";
    if (!details.password) errors.password = "Enter a password.";
    else if (step === "signup" && details.password.length < 8) errors.password = "Use at least 8 characters.";
    return errors;
}

export function createServedOnboardingPort(client: DashboardClient, settled: (state: PublicProfileState) => void, onboarding?: ProfileOnboardingState): ServedOnboardingPort {
  const accept = (result: PublicProfileState, allowActive = false) => {
    if (result.state === "active" && !allowActive) throw draftRequired();
    if (onboarding && (result.state === PROFILE_ONBOARDING_STATE && (result.operationId !== onboarding.operationId || result.profileId !== onboarding.profileId)
      || result.state === "active" && (result.profileId !== onboarding.profileId || result.duoState !== "ready"))) throw scopeReplaced();
    settled(result); return result;
  };
  const drafted = async (send: (request: { operationId: string }, draft: ProfileOnboardingState) => Promise<PublicProfileState>, allowActive?: boolean) => {
    if (!onboarding) throw draftRequired();
    return accept(await send({ operationId: onboarding.operationId }, onboarding), allowActive);
  };
  return Object.freeze<ServedOnboardingPort>({ validate: validateOnboarding, onboarding,
    complete: () => drafted(request => client.completeProfileOnboarding(request), true),
    cancel: () => drafted(request => client.cancelProfileOnboarding(request)),
    cancelDuo: (method, attemptId) => drafted(request => client.cancelProfileOnboardingDuo({ ...request, method, attemptId })),
    showBrowser: () => drafted(request => client.showProfileOnboardingBrowser(request)),
    reopenBrowser: () => drafted((request, { browser }) => client.reopenProfileOnboardingBrowser({ ...request, generation: browser.generation })),
    openPortal: () => drafted(request => client.openProfileOnboardingPortal(request)),
    start: method => drafted(request => client.startProfileOnboardingDuo({ ...request, method })),
    async confirmDuo(scope) {
      if (!onboarding || scope.operationId !== onboarding.operationId || scope.profileId !== onboarding.profileId) throw scopeReplaced();
      return accept(await client.confirmProfileOnboardingDuo(confirmRequest(scope)));
    },
    async resume() { return accept(await client.resumeProfile(), true); },
    async submit(step, details) {
      const result = step === "signup" ? await client.signUpProfile({ ...details, ucpathUsername: details.ucpathUsername ?? "", ucpathPassword: details.ucpathPassword ?? "" }) : await client.signInProfile({ email: details.email, password: details.password });
      if (step === "signup" && result.state !== PROFILE_ONBOARDING_STATE && !failedState(result)) throw draftRequired();
      return accept(result, step === "login");
    },
  });
}

export const duoMethodLabels = Object.freeze({ idle: "Not started", pending: "Pending", complete: "Completed", unknown: "Not confirmed", unavailable: "Unavailable" });
export function duoMethodPresentation(state: keyof typeof duoMethodLabels) {
  const failed = state === "unknown" || state === "unavailable";
  return {
    note: state === "complete" ? "This sign-in method is verified. No further enrollment is needed."
      : state === "unknown" ? "Relay could not confirm this attempt. In Duo, open Manage devices and remove any device you do not recognize, then start over."
      : failed ? "Relay cannot set up this method from here. Return to Relay to check setup."
      : state === "pending" ? "Waiting for Duo security key enrollment."
      : "Fast Duo creates the software key only when Duo requests it.",
    track: [
      { label: "Started", tone: state === "idle" ? "off" : "complete" },
      { label: failed ? "Not confirmed" : "Added in Duo", tone: failed ? "failed" : state === "idle" ? "off" : state },
      { label: "Confirmed by Relay", tone: state === "complete" ? "complete" : "off" },
    ],
  };
}

export function duoSummary(methods: DuoMethods, draft?: ProfileOnboardingState): string {
  if (draft) return `Security key: ${duoMethodLabels[draft.methods.key.state]}`;
  return methods.key ? "Security key ready" : "Security key not added";
}

const SIGN_IN_SENTENCES: Readonly<Record<string, string>> = Object.freeze({
  PROFILE_SIGN_IN_REFUSED: "Wrong email or password",
  COMMAND_OUTCOME_UNCERTAIN: "No reply from Relay. Reload the page to check.",
});
export const signInSentence = (code: string): string => SIGN_IN_SENTENCES[code] ?? operatorFailureSentence(code);

const BUSY_LABELS = [["runs", "run"], ["writes", "write"], ["duo", "Duo lease"], ["artifacts", "artifact"], ["children", "worker"], ["commands", "command"]] as const;
function withBusyCounts(sentence: string, counts: ProfileBusyCounts | undefined): string {
  if (counts === undefined) return sentence;
  const work = BUSY_LABELS.filter(([kind]) => counts[kind] > 0)
    .map(([kind, label]) => `${counts[kind]} ${label}${counts[kind] === 1 ? "" : "s"}`);
  return `${sentence} Busy with ${work.join(", ")}.`;
}

export function profileFailureSentence(state: FailedProfileState): string {
  return withBusyCounts(signInSentence(state.code), state.busyCounts);
}

export const reenrolWait = (operation: "duo-switch" | "duo-cancel", counts: ProfileBusyCounts | undefined): string =>
  withBusyCounts(operation === "duo-switch" ? "Relay will switch to the new key when this profile is idle." : "Relay will cancel setup when this profile is idle.", counts);
export const confirmRequest = ({ operationId, method, attemptId }: DuoConfirmationScope): ConfirmProfileOnboardingDuoRequest => ({ operationId, method, attemptId, operatorConfirmed: true });
export const reenrolFailure = (error: unknown): string =>
  operatorFailureSentence(error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "PROFILE_DUO_REENROL_UNCERTAIN");
export const closureUncertain = (state: PublicProfileState | undefined): boolean => state !== undefined && failedState(state) && state.code === "BROWSER_CLOSURE_UNPROVED";

const NO_PROBLEMS = Object.freeze({ problem: undefined, signInProblem: undefined });

export function signInProblems(state: PublicProfileState | undefined, authorityUnavailable: boolean,
  signInRefusal?: Extract<PublicProfileState, { state: "refused" }>): { problem: string | undefined; signInProblem: string | undefined } {
  if (authorityUnavailable) return { problem: operatorFailureSentence("PROFILE_AUTHORITY_UNAVAILABLE"), signInProblem: undefined };
  if (state === undefined) return { ...NO_PROBLEMS };
  if (state.state === "cancelling" || state.state === "refused" && state.code === "PROFILE_LOGOUT_BLOCKED") {
    return { problem: withBusyCounts(operatorFailureSentence("PROFILE_LOGOUT_BLOCKED"), state.busyCounts),
      signInProblem: signInRefusal === undefined ? undefined : profileFailureSentence(signInRefusal) };
  }
  const failed = failedState(state);
  if (failed && closureUncertain(state)) return { problem: signInSentence(state.code), signInProblem: undefined };
  if (state.state === "signed-out" && state.logoutIncomplete) return { problem: operatorFailureSentence("PROFILE_LOGOUT_INCOMPLETE"), signInProblem: undefined };
  if (failed) return { problem: undefined, signInProblem: profileFailureSentence(state) };
  return { ...NO_PROBLEMS };
}
