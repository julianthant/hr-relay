import { ProfileOnboardingBrowserFailureCodeSchema, PROFILE_ONBOARDING_STATE, profilePendingStep } from "../../../models/profiles/public-profile.js";
import type { PublicProfileState } from "../../../models/profiles/public-profile.js";
import type { DashboardClient } from "../../client/index.js";
import { closureUncertain, failedState } from "./onboarding-model.js";

const PAGE_REFUSALS = new Set<string>(["DASHBOARD_FRONTEND_NOT_OWNED", "PROFILE_SESSION_STALE"]);

export type SessionSettlement = { client: DashboardClient; state?: PublicProfileState; failure: boolean; gate?: boolean;
  signInRefusal?: Extract<PublicProfileState, { state: "refused" }> };
type PendingLogout = Extract<PublicProfileState, { state: "cancelling" | "refused" }>;

function heldLogout(state: PublicProfileState | undefined): PendingLogout | undefined {
  return state?.state === "cancelling" || state?.state === "refused" && state.code === "PROFILE_LOGOUT_BLOCKED" ? state : undefined;
}

function logoutSettlement(current: SessionSettlement, pending: PendingLogout, value: PublicProfileState, client: DashboardClient): SessionSettlement | undefined {
  const step = profilePendingStep("logout", value);
  const busyCounts = (step === "wait" && (value.state === "cancelling" || value.state === "refused") ? value.busyCounts : undefined) ?? pending.busyCounts;
  const counted = <T extends PublicProfileState>(kept: T): T => busyCounts === undefined ? kept : { ...kept, busyCounts };
  if (value.state === "refused" && step !== "terminal") {
    return { ...current, state: counted(value.code === "PROFILE_LOGOUT_BLOCKED" && pending.state === "refused" ? value : pending),
      signInRefusal: step === "wait" ? current.signInRefusal : value };
  }
  if (value.state === "cancelling" && (pending.state !== "cancelling" || value.operationId === pending.operationId)) {
    return { client, state: counted(value), failure: false, gate: current.gate, signInRefusal: current.signInRefusal };
  }
  return undefined;
}

function retainedSettlement(current: SessionSettlement | undefined, value: PublicProfileState, client: DashboardClient, gate: boolean): SessionSettlement {
  if (current?.client !== client || current.state?.state !== PROFILE_ONBOARDING_STATE || !failedState(value)) return { client, state: value, failure: false, gate };
  const draft = current.state;
  const closureUnproved = value.code === "BROWSER_CLOSURE_UNPROVED";
  const parsed = ProfileOnboardingBrowserFailureCodeSchema.safeParse(value.code);
  const code = parsed.success ? parsed.data : closureUnproved ? "DUO_SETUP_STOP_FAILED" as const : undefined;
  return { client, state: code === undefined ? draft : { ...draft, browser: { state: "failed", generation: draft.browser.generation, code } },
    failure: closureUnproved || code === undefined, gate: current.gate };
}

export function nextSettlement(current: SessionSettlement | undefined, value: PublicProfileState, client: DashboardClient, gate: boolean): SessionSettlement {
  const pending = current?.client === client ? heldLogout(current.state) : undefined;
  if (current !== undefined && pending !== undefined) {
    const kept = logoutSettlement(current, pending, value, client);
    if (kept !== undefined) return kept;
  }
  return retainedSettlement(current, value, client, gate);
}

export function sessionView(settlement: SessionSettlement | undefined, client: DashboardClient, enabled: boolean) {
  const owned: Partial<SessionSettlement> = enabled && settlement?.client === client ? settlement : {};
  const { state, signInRefusal } = owned;
  const active = state?.state === "active" ? state : undefined;
  const onboarding = state?.state === PROFILE_ONBOARDING_STATE ? state : undefined;
  const refusal = owned.gate === true && state?.state === "refused" && PAGE_REFUSALS.has(state.code) ? state.code : undefined;
  return { state, failure: owned.failure === true, active, onboarding, refusal, signInRefusal };
}

export function waitFlags(state: PublicProfileState | undefined, failure: boolean) {
  const loggingOut = heldLogout(state) !== undefined;
  const closureUnproved = closureUncertain(state);
  const recovering = failure && state === undefined || closureUnproved;
  const awaitingSession = recovering || loggingOut || state !== undefined && (failedState(state) || state.state === "signed-out" && state.resumable === true);
  return { closureUnproved, wait: { awaitingSession, loggingOut, pendingLogout: state?.state === "cancelling" ? state.operationId : undefined, recovering } };
}
