import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { PROFILE_ONBOARDING_STATE, PROFILE_WAIT_CODES, profilePendingStep } from "../../../models/profiles/public-profile.js";
import type { DuoReenrolState, ProfileBusyCounts, ProfileOnboardingState, PublicProfileState } from "../../../models/profiles/public-profile.js";
import type { DashboardClient } from "../../client/index.js";
import { DashboardClientError } from "../../client/errors.js";
import { confirmRequest, profileFailureSentence, reenrolFailure, reenrolWait, scopeReplaced, type ServedOnboardingPort } from "./onboarding-model.js";
import { errorCode, failedState } from "./onboarding-profile-state.js";
import { everySecond } from "./onboarding-session-model.js";

type Account = Extract<PublicProfileState, { state: "active" }>;
type ReenrolScope = {
  account: Account | undefined; settle: ((value: Account) => void) | undefined;
  client: DashboardClient; operationId: string | undefined; profileId: string | undefined; cancelOnly: boolean;
  pending: "duo-switch" | "duo-cancel" | undefined; closing: boolean; status: "open" | "settled" | "held"; revision: number; counts: ProfileBusyCounts | undefined;
};
type SwitchState = { held?: boolean; scope: ReenrolScope; feedback?: string | undefined; switching: boolean; waiting: boolean };
type Finish = (action: "complete" | "cancel", automatic?: boolean) => Promise<PublicProfileState>;
type ReenrolView = Readonly<{ setDraft: (draft: DuoReenrolState | undefined) => void; setUnavailable: (value: boolean) => void; setSwitchState: Dispatch<SetStateAction<SwitchState | undefined>> }>;
const asDraft = (state: DuoReenrolState): ProfileOnboardingState => ({ ...state, state: PROFILE_ONBOARDING_STATE });
const waitError = (error: unknown): boolean => PROFILE_WAIT_CODES.has(errorCode(error) ?? "");
const settled = (scope: ReenrolScope, feedback: string): SwitchState => ({ scope, switching: false, waiting: scope.pending !== undefined, feedback });

async function refreshAccount(scope: ReenrolScope, result: Account, current: () => boolean) {
  if (!scope.account) return;
  if (result.epoch !== scope.account.epoch) throw scopeReplaced();
  const fresh = await scope.client.readProfileSession();
  if (!current() || fresh.state !== "active" || fresh.profileId !== result.profileId || fresh.epoch !== result.epoch
    || fresh.duoState !== result.duoState) throw scopeReplaced();
  if (fresh.duoState === "not-set-up" && (await scope.client.readProfileDuoKeys({ profileId: fresh.profileId, epoch: fresh.epoch })).keys.length) throw scopeReplaced();
  if (current()) scope.settle?.(fresh);
}
const firstSetup = (scope: ReenrolScope) => scope.account?.duoState === "not-set-up";

function finishRefusal(scope: ReenrolScope, operation: "duo-switch" | "duo-cancel", result: Parameters<typeof profileFailureSentence>[0]) {
  if (!firstSetup(scope) && profilePendingStep(operation, result) === "wait") {
    scope.pending = operation;
    scope.counts = result.busyCounts ?? scope.counts;
    return reenrolWait(operation, scope.counts);
  }
  if (operation === "duo-switch" && result.code !== "PROFILE_AUTHORITY_CHANGED") return profileFailureSentence(result);
  return undefined;
}

function finishFailure(scope: ReenrolScope, failure: { error: unknown; feedback: string | undefined; uncertain: boolean; complete: boolean; automatic: boolean }) {
  if (scope.cancelOnly || failure.uncertain && firstSetup(scope)) {
    scope.status = "held";
    const subject = scope.cancelOnly ? "Cancellation" : "Duo setup";
    return { ...settled(scope, `${subject} could not be verified. Reload to check Account.`), held: true };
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
  return !scope.cancelOnly || action === "cancel" && !automatic;
}

function useReenrolFinish(scope: ReenrolScope, current: () => boolean, { setDraft, setSwitchState }: ReenrolView) {
  return useCallback<Finish>(async (action, automatic = false) => {
    const { client, operationId } = scope;
    if (operationId === undefined || !current() || scope.closing) throw scopeReplaced();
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

function useReenrolPoll(scope: ReenrolScope, current: () => boolean, finish: Finish, { setDraft, setUnavailable, setSwitchState }: ReenrolView) {
  useEffect(() => {
    const { client, operationId } = scope;
    if (operationId === undefined || scope.cancelOnly) return;
    const refused = (error: unknown) => {
      if (waitError(error)) {
        const counts = error instanceof DashboardClientError ? error.busyCounts : undefined;
        if (scope.pending === undefined || counts === undefined) return;
        scope.counts = counts;
        setSwitchState(settled(scope, reenrolWait(scope.pending, counts)));
        return;
      }
      if (error instanceof Error && "kind" in error && error.kind === "http") {
        scope.pending = undefined;
        setSwitchState(settled(scope, reenrolFailure(error)));
      }
      setUnavailable(true);
    };
    return everySecond(() => scope.closing || !current(), async () => {
      const revision = scope.revision;
      const stale = () => !current() || scope.revision !== revision;
      try {
        if (scope.pending === "duo-cancel") {
          await finish("cancel", true).catch(() => {});
          return;
        }
        const next = await client.readProfileDuoReenrol({ operationId });
        if (stale()) return;
        if (next.operationId !== scope.operationId || next.profileId !== scope.profileId) {
          scope.pending = undefined;
          setSwitchState(undefined);
          setUnavailable(true);
          return;
        }
        setDraft(next);
        setUnavailable(false);
        if (scope.pending === "duo-switch" && next.step === "ready") await finish("complete").catch(() => {});
      } catch (error) {
        if (!stale()) refused(error);
      }
    });
  }, [scope, current, finish, setDraft, setUnavailable, setSwitchState]);
}

async function reenrolStep(scope: ReenrolScope, current: () => boolean, setDraft: ReenrolView["setDraft"], action: () => Promise<DuoReenrolState>) {
  if (!current() || scope.closing || scope.cancelOnly) throw scopeReplaced();
  const revision = ++scope.revision;
  const next = await action();
  if (!current() || scope.revision !== revision || next.operationId !== scope.operationId || next.profileId !== scope.profileId) throw scopeReplaced();
  setDraft(next);
  return asDraft(next);
}
async function beginReenrol(scope: ReenrolScope, current: () => boolean, { setUnavailable, setDraft }: ReenrolView): Promise<string | undefined> {
  if (!current() || scope.closing) return reenrolFailure(scopeReplaced());
  scope.closing = true;
  try {
    const next = await scope.client.beginProfileDuoReenrol();
    if (scope.account && next.profileId !== scope.account.profileId || next.cancelOnly && !firstSetup(scope)) throw scopeReplaced();
    if (current()) {
      setUnavailable(false);
      setDraft(next);
    }
    return undefined;
  } catch (error) {
    return errorCode(error) === "PROFILE_AUTHORITY_UNAVAILABLE" ? "Check your saved UCSD username and password in Account." : reenrolFailure(error);
  } finally {
    scope.closing = false;
  }
}

export function useDuoReenrol(client: DashboardClient, enabled: boolean, account?: Account, settle?: (value: Account) => void) {
  const [loaded, setLoaded] = useState<{ client: DashboardClient; account: Account | undefined; draft: DuoReenrolState }>();
  const state = enabled && loaded?.client === client && loaded.account === account ? loaded.draft : undefined;
  if (loaded && !state) setLoaded(undefined);
  const [unavailable, setUnavailable] = useState(false);
  const live = useRef(false), returnFocus = useRef(false);
  useEffect(() => {
    live.current = enabled;
    return () => {
      live.current = false;
      returnFocus.current = false;
    };
  }, [client, enabled]);
  const operationId = state?.operationId, profileId = state?.profileId, cancelOnly = state?.cancelOnly === true;
  const scope = useMemo<ReenrolScope>(
    () => ({ account, settle, client, operationId, profileId, cancelOnly, pending: undefined, closing: false, status: "open", revision: 0, counts: undefined }),
    [account, settle, client, operationId, profileId, cancelOnly],
  );
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const current = useCallback(() => live.current && enabled && currentScope.current === scope && scope.status === "open", [enabled, scope]);
  const [switchState, setSwitchState] = useState<SwitchState>();
  const setDraft = useCallback((draft: DuoReenrolState | undefined) => {
    returnFocus.current = draft === undefined;
    setLoaded(draft && { client, account, draft });
  }, [client, account]);
  const view = { setDraft, setUnavailable, setSwitchState };
  const finish = useReenrolFinish(scope, current, view);
  useReenrolPoll(scope, current, finish, view);
  const reenrolSwitch = switchState?.scope === scope ? switchState : undefined;
  const port = useMemo<ServedOnboardingPort | undefined>(() => {
    if (state === undefined) return undefined;
    const step = (action: () => Promise<DuoReenrolState>) => reenrolStep(scope, current, setDraft, action);
    const id = { operationId: state.operationId };
    return Object.freeze<ServedOnboardingPort>({ reenrol: true, firstSetup: firstSetup(scope), cancelOnly: scope.cancelOnly, reenrolSwitch,
      onboarding: asDraft(state), unavailable, authorityScope: scope,
      complete: () => finish("complete"), cancel: () => finish("cancel"),
      cancelDuo: (method, attemptId) => step(() => client.cancelProfileDuoReenrolAttempt({ ...id, method, attemptId })),
      showBrowser: () => step(() => client.showProfileDuoReenrolBrowser(id)),
      reopenBrowser: () => step(() => client.reopenProfileDuoReenrolBrowser({ ...id, generation: state.browser.generation })),
      openPortal: () => step(() => client.openProfileDuoReenrolPortal(id)),
      start: method => step(() => client.startProfileDuoReenrol({ ...id, method })),
      confirmDuo: confirmation => step(() => client.confirmProfileDuoReenrol(confirmRequest(confirmation))),
    });
  }, [client, current, finish, reenrolSwitch, setDraft, state, unavailable, scope]);
  return { port, returnFocus, begin: (present = () => true) => beginReenrol(scope, () => current() && present(), view) };
}
