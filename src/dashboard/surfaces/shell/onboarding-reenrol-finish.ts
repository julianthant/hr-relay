import { useCallback, type Dispatch, type SetStateAction } from "react";
import { profilePendingStep } from "../../../models/profiles/public-profile.js";
import type { DuoReenrolState, ProfileBusyCounts, PublicProfileState } from "../../../models/profiles/public-profile.js";
import type { DashboardClient } from "../../client/index.js";
import { readWithDeadline } from "../../client/read-deadline.js";
import { profileFailureSentence, reenrolFailure, reenrolWait, scopeReplaced } from "./onboarding-model.js";
import { failedState } from "./onboarding-profile-state.js";

export type Account = Extract<PublicProfileState, { state: "active" }>;
export type ReenrolScope = {
  account: Account | undefined; settle: ((value: Account) => void) | undefined;
  client: DashboardClient; operationId: string | undefined; profileId: string | undefined; cancelOnly: boolean;
  pending: "duo-switch" | "duo-cancel" | undefined; closing: boolean; status: "open" | "settled" | "held";
  mountSetup: () => () => void; passive: boolean; mounted: boolean; visibilityChanged?: () => void;
  checkStart?: boolean; revision: number; inFlightSteps: number; counts: ProfileBusyCounts | undefined;
};
export type SwitchState = { held?: boolean; scope: ReenrolScope; feedback?: string | undefined; switching: boolean; waiting: boolean };
export type Finish = (action: "complete" | "cancel", automatic?: boolean) => Promise<PublicProfileState>;
export type ReenrolView = Readonly<{
  setDraft: (draft: DuoReenrolState | undefined) => void;
  setUnavailable: (value: boolean) => void;
  setSwitchState: Dispatch<SetStateAction<SwitchState | undefined>>;
}>;
export const settled = (scope: ReenrolScope, feedback: string): SwitchState => ({ scope, switching: false, waiting: scope.pending !== undefined, feedback });
export const firstSetup = (scope: ReenrolScope) => scope.account?.duoState === "not-set-up";

async function refreshAccount(scope: ReenrolScope, result: Account, current: () => boolean) {
  if (!scope.account) return;
  if (result.epoch !== scope.account.epoch) throw scopeReplaced();
  const fresh = await (firstSetup(scope)
    ? readWithDeadline(signal => scope.client.readProfileSession(signal), "DASHBOARD_READ_FAILED")
    : scope.client.readProfileSession());
  if (!current() || fresh.state !== "active" || fresh.profileId !== result.profileId || fresh.epoch !== result.epoch
    || fresh.duoState !== result.duoState) throw scopeReplaced();
  if (firstSetup(scope)) {
    const { keys } = await readWithDeadline(
      signal => scope.client.readProfileDuoKeys({ profileId: fresh.profileId, epoch: fresh.epoch }, signal), "DASHBOARD_READ_FAILED");
    if ((keys.length > 0) !== (fresh.duoState === "ready")) throw scopeReplaced();
  }
  if (current()) scope.settle?.(fresh);
}

function finishRefusal(scope: ReenrolScope, operation: "duo-switch" | "duo-cancel", result: Parameters<typeof profileFailureSentence>[0]) {
  if (!firstSetup(scope) && profilePendingStep(operation, result) === "wait") {
    scope.pending = operation;
    scope.counts = result.busyCounts ?? scope.counts;
    return reenrolWait(operation, scope.counts);
  }
  if (operation === "duo-switch" && result.code !== "PROFILE_AUTHORITY_CHANGED") return profileFailureSentence(result);
  return undefined;
}

function uncertainMessage(scope: ReenrolScope, complete: boolean) {
  if (scope.cancelOnly) return "Could not confirm the cancellation";
  if (firstSetup(scope)) return "Duo setup uncertain, reload to check Account";
  return complete ? "Key change uncertain, restart Relay if locked out" : "Could not confirm the cancellation";
}

function finishFailure(scope: ReenrolScope, failure: { error: unknown; feedback: string | undefined; uncertain: boolean; complete: boolean; automatic: boolean }) {
  if (scope.cancelOnly || failure.uncertain) {
    scope.status = "held";
    return { ...settled(scope, uncertainMessage(scope, failure.complete)), held: true };
  }
  const message = failure.feedback ?? reenrolFailure(failure.error);
  if (scope.pending !== undefined || failure.complete) return settled(scope, message);
  if (failure.automatic) return settled(scope, `Duo setup not cancelled. ${message}`);
  return undefined;
}

function finishedAccount(scope: ReenrolScope, result: PublicProfileState, complete: boolean): Account {
  const expected = complete ? "ready" : scope.account?.duoState ?? "ready";
  if (result.state !== "active" || result.profileId !== scope.profileId || result.duoState !== expected) throw scopeReplaced();
  return result;
}

function allowsFinish(scope: ReenrolScope, action: Parameters<Finish>[0], automatic: boolean): boolean {
  return !scope.closing && scope.inFlightSteps === 0 && (!scope.cancelOnly || action === "cancel" && !automatic);
}

export function useReenrolFinish(scope: ReenrolScope, current: () => boolean, { setDraft, setSwitchState }: ReenrolView) {
  return useCallback<Finish>(async (action, automatic = false) => {
    const { client, operationId } = scope;
    if (operationId === undefined || !current()) throw scopeReplaced();
    if (!allowsFinish(scope, action, automatic)) throw scopeReplaced();
    const complete = action === "complete";
    const operation = complete ? "duo-switch" : "duo-cancel";
    scope.closing = true;
    scope.revision++;
    scope.pending = undefined;
    if (complete) setSwitchState(previous => previous?.scope === scope ? { ...previous, switching: true } : { scope, switching: true, waiting: false });
    let feedback: string | undefined;
    let uncertain = true;
    try {
      const result = await (complete ? client.commitProfileDuoReenrol({ operationId }) : client.cancelProfileDuoReenrol({ operationId }));
      if (!current()) throw scopeReplaced();
      if (failedState(result)) {
        uncertain = result.state === "error" || result.code === "PROFILE_DUO_REENROL_UNCERTAIN";
        feedback = finishRefusal(scope, operation, result);
        throw Object.assign(new Error(result.code), { code: result.code });
      }
      const account = finishedAccount(scope, result, complete);
      await refreshAccount(scope, account, current);
      if (!current()) throw scopeReplaced();
      scope.status = "settled";
      setDraft(undefined);
      return account;
    } catch (error) {
      if (current()) setSwitchState(finishFailure(scope, { error, feedback, uncertain, complete, automatic }));
      throw error;
    } finally {
      scope.closing = false;
    }
  }, [scope, current, setDraft, setSwitchState]);
}
