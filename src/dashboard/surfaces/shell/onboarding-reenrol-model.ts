import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { PROFILE_ONBOARDING_STATE, PROFILE_WAIT_CODES } from "../../../models/profiles/public-profile.js";
import type { DuoReenrolState, ProfileOnboardingState } from "../../../models/profiles/public-profile.js";
import type { SettingsExitGuard } from "../../app/navigation/navigation-model.js";
import type { DashboardClient } from "../../client/index.js";
import { DashboardClientError } from "../../client/errors.js";
import { readWithDeadline } from "../../client/read-deadline.js";
import { refusedHttp } from "./onboarding-duo-model.js";
import { confirmRequest, reenrolFailure, reenrolWait, scopeReplaced, type ServedOnboardingPort } from "./onboarding-model.js";
import { errorCode } from "./onboarding-profile-state.js";
import { firstSetup, settled, useReenrolFinish, type Account, type Finish, type ReenrolScope, type ReenrolView, type SwitchState } from "./onboarding-reenrol-finish.js";
import { mountSetup, passiveDraft, watchSetup } from "./onboarding-reenrol-visibility.js";

const asDraft = (state: DuoReenrolState): ProfileOnboardingState => ({ ...state, state: PROFILE_ONBOARDING_STATE });
const waitError = (error: unknown): boolean => PROFILE_WAIT_CODES.has(errorCode(error) ?? "");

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
    return watchSetup(scope, current, async () => {
      const revision = scope.revision;
      const overlapsStep = scope.inFlightSteps > 0;
      const stale = () => overlapsStep || !current() || scope.revision !== revision;
      try {
        if (scope.pending === "duo-cancel") {
          if (!overlapsStep) await finish("cancel", true).catch(() => {});
          return;
        }
        const next = await client.readProfileDuoReenrol({ operationId });
        if (stale()) return;
        if (next.operationId !== scope.operationId || next.profileId !== scope.profileId) {
          scope.passive = false;
          scope.pending = undefined;
          setSwitchState(undefined);
          setUnavailable(true);
          return;
        }
        scope.passive = passiveDraft(scope.account, next);
        setDraft(next);
        setUnavailable(false);
        if (scope.pending === "duo-switch" && next.step === "ready") await finish("complete").catch(() => {});
      } catch (error) {
        if (!stale()) {
          scope.passive = false;
          refused(error);
        }
      }
    });
  }, [scope, current, finish, setDraft, setUnavailable, setSwitchState]);
}

async function reenrolStep(scope: ReenrolScope, current: () => boolean, setDraft: ReenrolView["setDraft"], action: () => Promise<DuoReenrolState>) {
  if (!current() || scope.closing || scope.cancelOnly) throw scopeReplaced();
  scope.passive = false;
  const revision = ++scope.revision;
  scope.inFlightSteps++;
  try {
    const next = await action();
    if (!current() || scope.revision !== revision || next.operationId !== scope.operationId || next.profileId !== scope.profileId) throw scopeReplaced();
    setDraft(next);
    return asDraft(next);
  } finally {
    scope.inFlightSteps--;
  }
}
async function checkStart(scope: ReenrolScope, current: () => boolean) {
  const fresh = await readWithDeadline(signal => scope.client.readProfileSession(signal), "DASHBOARD_READ_FAILED");
  const owner = scope.account;
  if (!owner || !current() || fresh.state !== "active" || fresh.profileId !== owner.profileId || fresh.epoch !== owner.epoch || fresh.duoState !== owner.duoState) throw scopeReplaced();
  scope.checkStart = false;
}

async function beginReenrol(scope: ReenrolScope, current: () => boolean, { setUnavailable, setDraft }: ReenrolView): Promise<string | undefined> {
  if (!current() || scope.closing) return reenrolFailure(scopeReplaced());
  scope.closing = true;
  try {
    if (scope.checkStart) {
      await checkStart(scope, current);
      return undefined;
    }
    const next = await scope.client.beginProfileDuoReenrol();
    if (scope.account && next.profileId !== scope.account.profileId || next.cancelOnly && !firstSetup(scope)) throw scopeReplaced();
    if (current()) {
      setUnavailable(false);
      setDraft(next);
    }
    return undefined;
  } catch (error) {
    scope.checkStart = scope.checkStart === true || !refusedHttp(error);
    if (scope.checkStart) {
      return "Could not confirm setup, check status";
    }
    return errorCode(error) === "PROFILE_AUTHORITY_UNAVAILABLE" ? "Check your saved UCSD username and password." : reenrolFailure(error);
  } finally {
    scope.closing = false;
  }
}

function createReenrolPort(
  scope: ReenrolScope,
  current: () => boolean,
  finish: Finish,
  { state, unavailable, reenrolSwitch, setDraft }: {
    state: DuoReenrolState | undefined;
    unavailable: boolean;
    reenrolSwitch: SwitchState | undefined;
    setDraft: ReenrolView["setDraft"];
  },
): ServedOnboardingPort | undefined {
  if (state === undefined) return undefined;
  const { client } = scope;
  const step = (action: () => Promise<DuoReenrolState>) => reenrolStep(scope, current, setDraft, action);
  const id = { operationId: state.operationId };
  return Object.freeze<ServedOnboardingPort>({ reenrol: true, firstSetup: firstSetup(scope), cancelOnly: scope.cancelOnly, reenrolSwitch,
    onboarding: asDraft(state), unavailable, authorityScope: scope, mountSetup: scope.mountSetup,
    complete: () => finish("complete"), cancel: () => finish("cancel"),
    cancelDuo: (method, attemptId) => step(() => client.cancelProfileDuoReenrolAttempt({ ...id, method, attemptId })),
    showBrowser: () => step(() => client.showProfileDuoReenrolBrowser(id)),
    reopenBrowser: () => step(() => client.reopenProfileDuoReenrolBrowser({ ...id, generation: state.browser.generation })),
    openPortal: () => step(() => client.openProfileDuoReenrolPortal(id)),
    start: method => step(() => client.startProfileDuoReenrol({ ...id, method })),
    confirmDuo: confirmation => step(() => client.confirmProfileDuoReenrol(confirmRequest(confirmation))),
  });
}

function resetReenrolLifetime(live: RefObject<boolean>, returnFocus: RefObject<boolean>, returnOwner: RefObject<(() => boolean) | undefined>) {
  live.current = false;
  returnFocus.current = false;
  returnOwner.current = undefined;
}
export function useDuoReenrol(client: DashboardClient, enabled: boolean, account?: Account, settle?: (value: Account) => void) {
  const [loaded, setLoaded] = useState<{ client: DashboardClient; account: Account | undefined; draft: DuoReenrolState }>();
  const state = enabled && loaded?.client === client && loaded.account === account ? loaded.draft : undefined;
  if (loaded && !state) setLoaded(undefined);
  const [unavailable, setUnavailable] = useState(false);
  const live = useRef(false), returnFocus = useRef(false);
  const returnOwner = useRef<() => boolean>(undefined);
  useEffect(() => {
    live.current = enabled;
    return () => resetReenrolLifetime(live, returnFocus, returnOwner);
  }, [client, enabled]);
  const operationId = state?.operationId, profileId = state?.profileId, cancelOnly = state?.cancelOnly === true;
  const initiallyPassive = useRef(false);
  const scope = useMemo<ReenrolScope>(
    () => {
      const owner: ReenrolScope = { account, settle, client, operationId, profileId, cancelOnly, pending: undefined, closing: false,
        status: "open", revision: 0, inFlightSteps: 0, counts: undefined, passive: initiallyPassive.current, mounted: false,
        mountSetup: () => mountSetup(owner) };
      return owner;
    },
    [account, settle, client, operationId, profileId, cancelOnly],
  );
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const current = useCallback(() => live.current && enabled && currentScope.current === scope && scope.status === "open", [enabled, scope]);
  const [switchState, setSwitchState] = useState<SwitchState>();
  const setDraft = useCallback((draft: DuoReenrolState | undefined) => {
    returnFocus.current = draft === undefined && returnOwner.current?.() === true;
    if (draft === undefined) returnOwner.current = undefined;
    initiallyPassive.current = passiveDraft(account, draft);
    setLoaded(draft && { client, account, draft });
  }, [client, account]);
  const view = { setDraft, setUnavailable, setSwitchState };
  const finish = useReenrolFinish(scope, current, view);
  useReenrolPoll(scope, current, finish, view);
  const reenrolSwitch = switchState?.scope === scope ? switchState : undefined;
  const port = useMemo(
    () => createReenrolPort(scope, current, finish, { state, unavailable, reenrolSwitch, setDraft }),
    [scope, current, finish, state, unavailable, reenrolSwitch, setDraft],
  );
  const [held, hold] = useState<ReenrolScope>();
  const begin = (present = () => true, ownsReturn = () => true, requestExit: SettingsExitGuard = proceed => proceed()) => {
    const ownsSetup = () => current() && present() && ownsReturn();
    return beginReenrol(scope, ownsSetup, {
      ...view, setDraft: draft => requestExit(() => {
        if (!ownsSetup()) return;
        returnOwner.current = ownsReturn;
        setDraft(draft);
      }),
    }).finally(() => { if (current()) hold(scope.checkStart ? scope : undefined); });
  };
  return { port, returnFocus, begin, checkingStart: held === scope };
}
