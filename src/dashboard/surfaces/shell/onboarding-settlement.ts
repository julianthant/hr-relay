import { ProfileOnboardingBrowserFailureCodeSchema, PROFILE_ONBOARDING_STATE, profilePendingStep } from "../../../models/profiles/public-profile.js";
import type { PublicProfileState } from "../../../models/profiles/public-profile.js";
import { DashboardClientError } from "../../client/errors.js";
import type { DashboardClient } from "../../client/index.js";
import { readDeadlineExpired } from "../../client/read-deadline.js";
import { DASHBOARD_READ_FAILED } from "./onboarding-account-model.js";
import type { SessionCore } from "./onboarding-session-model.js";
import { closureUncertain, failedState, heldLogout, type PendingLogout } from "./onboarding-profile-state.js";

export type SessionSettlement = { client: DashboardClient; state?: PublicProfileState; failure: boolean; startupFailure?: boolean; gate?: boolean;
  signInRefusal?: Extract<PublicProfileState, { state: "refused" }> };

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
  const closureUnproved = closureUncertain(value);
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
  const refusal = owned.gate === true && state?.state === "refused" ? state.code : undefined;
  const failure = owned.failure === true;
  const wait = waitFlags(state, failure, owned.startupFailure === true);
  return { state, failure, active, onboarding, refusal, signInRefusal, wait };
}

function waitFlags(state: PublicProfileState | undefined, failure: boolean, startupFailure: boolean) {
  const loggingOut = heldLogout(state) !== undefined;
  const recovering = failure && state === undefined || closureUncertain(state);
  const awaitingSession = recovering || loggingOut;
  return { idle: startupFailure && state === undefined, awaitingSession, loggingOut, pendingLogout: state?.state === "cancelling" ? state.operationId : undefined, recovering };
}

export const staleRead = (value: PublicProfileState): boolean => value.state === "refused" && value.code === "PROFILE_SESSION_STALE";

export type RetryGate = { idle: boolean; resume?: () => void };
type SessionWait = Pick<ReturnType<typeof waitFlags>, "recovering" | "loggingOut" | "pendingLogout">;

function settlesWait(value: PublicProfileState, { recovering, loggingOut, pendingLogout }: SessionWait, idle: boolean): boolean {
  if (value.state === "active") return true;
  if (recovering && !staleRead(value) && (idle || !closureUncertain(value))) return true;
  return loggingOut && !staleRead(value) && (value.state !== "cancelling" || pendingLogout === undefined || value.operationId === pendingLogout);
}

export function readSession(core: SessionCore, current: () => boolean, settle = core.settle, startup = false): Promise<void> {
  return core.read().then(value => { if (current()) settle(value); }, (error: unknown) => {
    if (!current()) return;
    if (readDeadlineExpired(error)) settle({ state: "error", code: DASHBOARD_READ_FAILED });
    else if (error instanceof DashboardClientError && error.kind === "schema") settle({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" });
    else core.fail(startup);
  });
}

export function readWaitingSession(core: SessionCore, wait: SessionWait, gate: RetryGate, stop: () => void): Promise<void> {
  const { idle } = gate;
  const current = core.watch(core.generation.current);
  function settle(value: PublicProfileState) {
    if (closureUncertain(value)) gate.idle = false;
    else if (wait.recovering) stop();
    core.settle(value);
  }
  return core.read().then(value => {
    if (current() && settlesWait(value, wait, idle)) settle(value);
  }, (error: unknown) => {
    if (current() && error instanceof DashboardClientError && error.kind === "schema") settle({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" });
  });
}
