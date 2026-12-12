import { PROFILE_ONBOARDING_STATE, type ProfileOnboardingState, type PublicProfileState } from "../../../models/profiles/public-profile.js";

export type FailedProfileState = Extract<PublicProfileState, { state: "refused" | "error" }>;
export const failedState = (state: PublicProfileState): state is FailedProfileState => state.state === "refused" || state.state === "error";
export const sameDraft = (state: PublicProfileState | undefined, draft: Readonly<{ operationId: string; profileId: string }>): state is ProfileOnboardingState =>
  state?.state === PROFILE_ONBOARDING_STATE && state.operationId === draft.operationId && state.profileId === draft.profileId;
export type PendingLogout = Extract<PublicProfileState, { state: "cancelling" | "refused" }>;
export const heldLogout = (state: PublicProfileState | undefined): PendingLogout | undefined =>
  state?.state === "cancelling" || state?.state === "refused" && state.code === "PROFILE_LOGOUT_BLOCKED" ? state : undefined;
export const methodFailed = (state: ProfileOnboardingState["methods"]["key"]["state"] | undefined): boolean => state === "unknown" || state === "unavailable";
export const errorCode = (error: unknown): string | undefined => error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
export const closureUncertain = (state: PublicProfileState | undefined): boolean => state !== undefined && failedState(state) && state.code === "BROWSER_CLOSURE_UNPROVED";
