import { ProfileOnboardingBrowserFailureCodeSchema, PROFILE_ONBOARDING_STATE, profilePendingStep } from "../../../models/profiles/public-profile.js";
import type { PublicProfileState } from "../../../models/profiles/public-profile.js";
import type { DashboardClient } from "../../client/index.js";
import { awaitingLogout, closureUncertain } from "./onboarding-model.js";

const PAGE_REFUSALS = new Set<string>(["DASHBOARD_FRONTEND_NOT_OWNED", "PROFILE_SESSION_STALE"]);

export type SessionSettlement = { client: DashboardClient; state?: PublicProfileState; failure: boolean; gate?: boolean;
  signInRefusal?: Extract<PublicProfileState, { state: "refused" }> };
type PendingLogout = Extract<PublicProfileState, { state: "cancelling" | "refused" }>;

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

function failedBrowserCode(value: PublicProfileState) {
  if (value.state !== "refused" && value.state !== "error") return { closureUnproved: false, code: undefined };
  const parsed = ProfileOnboardingBrowserFailureCodeSchema.safeParse(value.code);
  const closureUnproved = value.code === "BROWSER_CLOSURE_UNPROVED";
  return { closureUnproved, code: parsed.success ? parsed.data : closureUnproved ? "DUO_SETUP_STOP_FAILED" as const : undefined };
}

function retainedSettlement(current: SessionSettlement | undefined, value: PublicProfileState, client: DashboardClient, gate: boolean): SessionSettlement {
  const retained = current?.client === client && current.state?.state === PROFILE_ONBOARDING_STATE && (value.state === "refused" || value.state === "error");
  const { closureUnproved, code } = failedBrowserCode(value);
  const retainedState = retained && current.state?.state === PROFILE_ONBOARDING_STATE && code !== undefined
    ? { ...current.state, browser: { state: "failed" as const, generation: current.state.browser.generation, code } } : current?.state;
  return { client, state: retained ? retainedState : value, failure: retained && (closureUnproved || code === undefined), gate: retained ? current?.gate : gate };
}

export function nextSettlement(current: SessionSettlement | undefined, value: PublicProfileState, client: DashboardClient, gate: boolean): SessionSettlement {
  const pending = current?.client === client && awaitingLogout(current.state) ? current.state : undefined;
  if (current !== undefined && pending !== undefined && (pending.state === "cancelling" || pending.state === "refused")) {
    const kept = logoutSettlement(current, pending, value, client);
    if (kept !== undefined) return kept;
  }
  return retainedSettlement(current, value, client, gate);
}

export function sessionView(settlement: SessionSettlement | undefined, client: DashboardClient, enabled: boolean) {
  const owned = enabled && settlement?.client === client ? settlement : undefined;
  const state = owned?.state;
  const active = state?.state === "active" ? state : undefined;
  const onboarding = state?.state === PROFILE_ONBOARDING_STATE ? state : undefined;
  const gated = settlement?.client === client && settlement.gate === true;
  const refusal = gated && state?.state === "refused" && PAGE_REFUSALS.has(state.code) ? state.code : undefined;
  return { state, failure: owned?.failure === true, active, onboarding, refusal, signInRefusal: owned?.signInRefusal };
}

export function waitFlags(state: PublicProfileState | undefined, failure: boolean) {
  const loggingOut = awaitingLogout(state);
  const closureUnproved = closureUncertain(state);
  const recovering = failure && state === undefined || closureUnproved;
  const awaitingSession = recovering || loggingOut || state?.state === "refused" || state?.state === "error" || state?.state === "signed-out" && state.resumable === true;
  return { closureUnproved, wait: { awaitingSession, loggingOut, pendingLogout: state?.state === "cancelling" ? state.operationId : undefined, recovering } };
}
