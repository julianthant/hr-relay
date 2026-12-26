import { PROFILE_ONBOARDING_STATE } from "../../../models/profiles/public-profile.js";
import type { DashboardClient } from "../../client/index.js";
import type { ConfirmProfileOnboardingDuoRequest, ProfileBusyCounts, ProfileOnboardingState, ProfileOnboardingMethod, PublicProfileState } from "../../../models/profiles/public-profile.js";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import { closureUncertain, errorCode, failedState, heldLogout, sameDraft, type FailedProfileState } from "./onboarding-profile-state.js";

export type OnboardingStep = "duo" | "ready";
type DuoMethods = { key: boolean };
export type DuoConfirmationScope = Readonly<Pick<ConfirmProfileOnboardingDuoRequest, "operationId" | "method" | "attemptId"> & {
  profileId: ProfileOnboardingState["profileId"]; generation: number; authorityScope: object | undefined;
}>;

export interface ServedOnboardingPort {
  readonly onboarding?: ProfileOnboardingState;
  readonly unavailable?: boolean;
  readonly reenrol?: true;
  readonly firstSetup?: boolean;
  readonly cancelOnly?: boolean;
  readonly reenrolSwitch?: { readonly held?: boolean; readonly waiting: boolean; readonly switching: boolean; readonly feedback?: string | undefined };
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
}

const authoritySentence = (): string => operatorFailureSentence("PROFILE_AUTHORITY_UNAVAILABLE");
export const scopeReplaced = (): Error => new Error("ONBOARDING_SCOPE_REPLACED");
const draftRequired = (): Error => new Error("ONBOARDING_DRAFT_REQUIRED");

export function createServedOnboardingPort(client: DashboardClient, settled: (state: PublicProfileState) => void, onboarding?: ProfileOnboardingState): ServedOnboardingPort {
  const accept = (result: PublicProfileState, allowActive = false) => {
    if (result.state === "active" && !allowActive) throw draftRequired();
    if (onboarding && (result.state === PROFILE_ONBOARDING_STATE && !sameDraft(result, onboarding)
      || result.state === "active" && (result.profileId !== onboarding.profileId || result.duoState !== "ready"))) throw scopeReplaced();
    settled(result);
    return result;
  };
  const drafted = async (send: (request: { operationId: string }, draft: ProfileOnboardingState) => Promise<PublicProfileState>, allowActive?: boolean) => {
    if (!onboarding) throw draftRequired();
    return accept(await send({ operationId: onboarding.operationId }, onboarding), allowActive);
  };
  return Object.freeze<ServedOnboardingPort>({ onboarding,
    complete: () => drafted(request => client.completeProfileOnboarding(request), true),
    cancel: () => drafted(request => client.cancelProfileOnboarding(request)),
    cancelDuo: (method, attemptId) => drafted(request => client.cancelProfileOnboardingDuo({ ...request, method, attemptId })),
    showBrowser: () => drafted(request => client.showProfileOnboardingBrowser(request)),
    reopenBrowser: () => drafted((request, { browser }) => client.reopenProfileOnboardingBrowser({ ...request, generation: browser.generation })),
    openPortal: () => drafted(request => client.openProfileOnboardingPortal(request)),
    start: method => drafted(request => client.startProfileOnboardingDuo({ ...request, method })),
    async confirmDuo(scope) {
      if (!sameDraft(onboarding, scope)) throw scopeReplaced();
      return accept(await client.confirmProfileOnboardingDuo(confirmRequest(scope)));
    },
  });
}

export const duoMethodLabels = Object.freeze({ idle: "Not started", pending: "Pending", complete: "Done", unknown: "Not confirmed", unavailable: "Unavailable" });
export const duoNextStep = {
  idle: "In Duo, open Other options, then Manage devices",
  pending: "Add the matching device in Duo",
  complete: "Go back to Relay to finish",
  unknown: "Check Manage devices in Duo",
  unavailable: "Return to Relay to check setup",
} as const;
export const duoRecovery = "Remove unfamiliar devices, then restart setup in Relay";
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

export const signInSentence = (code: string): string =>
  code === "COMMAND_OUTCOME_UNCERTAIN" ? "No reply from Relay, reload to check" : operatorFailureSentence(code);

const BUSY_LABELS = [["runs", "run"], ["writes", "write"], ["duo", "Duo session"], ["artifacts", "artifact"], ["children", "worker"], ["commands", "command"]] as const;
function withBusyCounts(sentence: string, counts: ProfileBusyCounts | undefined, waiting = false): string {
  if (counts === undefined) return waiting ? `${sentence} when current work is done` : sentence;
  const work = BUSY_LABELS.filter(([kind]) => counts[kind] > 0)
    .map(([kind, label]) => `${counts[kind]} ${waiting && kind === "artifacts" ? "file" : label}${counts[kind] === 1 ? "" : "s"}`);
  if (!waiting) return `${sentence} Busy with ${work.join(", ")}.`;
  return work.length === 1 ? `${sentence} after ${work[0]}` : `${sentence} when current work is done`;
}

export function profileFailureSentence(state: FailedProfileState): string {
  return withBusyCounts(signInSentence(state.code), state.busyCounts);
}

export const reenrolWait = (operation: "duo-switch" | "duo-cancel", counts: ProfileBusyCounts | undefined): string =>
  withBusyCounts(operation === "duo-switch" ? "Switches" : "Cancels setup", counts, true);
export const confirmRequest = ({ operationId, method, attemptId }: DuoConfirmationScope): ConfirmProfileOnboardingDuoRequest => ({ operationId, method, attemptId, operatorConfirmed: true });
export const reenrolFailure = (error: unknown): string =>
  errorCode(error) === "PROFILE_AUTHORITY_CHANGED" ? "Cancel setup, check your UCSD sign-in in Account, then start setup again."
    : operatorFailureSentence(errorCode(error) ?? "PROFILE_DUO_REENROL_UNCERTAIN");

const NO_PROBLEMS = Object.freeze({ problem: undefined, signInProblem: undefined });

export function signInProblems(state: PublicProfileState | undefined, authorityUnavailable: boolean,
  signInRefusal?: Extract<PublicProfileState, { state: "refused" }>): { problem: string | undefined; signInProblem: string | undefined } {
  if (authorityUnavailable) return { problem: authoritySentence(), signInProblem: undefined };
  if (state === undefined) return { ...NO_PROBLEMS };
  const pending = heldLogout(state);
  if (pending) {
    return { problem: withBusyCounts(operatorFailureSentence("PROFILE_LOGOUT_BLOCKED"), pending.busyCounts),
      signInProblem: signInRefusal === undefined ? undefined : profileFailureSentence(signInRefusal) };
  }
  const failed = failedState(state);
  if (failed && closureUncertain(state)) return { problem: signInSentence(state.code), signInProblem: undefined };
  if (state.state === "signed-out" && state.logoutIncomplete) return { problem: operatorFailureSentence("PROFILE_LOGOUT_INCOMPLETE"), signInProblem: undefined };
  if (failed) return { problem: undefined, signInProblem: profileFailureSentence(state) };
  return { ...NO_PROBLEMS };
}
