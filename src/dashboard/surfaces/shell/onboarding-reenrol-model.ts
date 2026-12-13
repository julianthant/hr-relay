import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { PROFILE_ONBOARDING_STATE, PROFILE_WAIT_CODES, profilePendingStep } from "../../../models/profiles/public-profile.js";
import type { DuoReenrolState, ProfileBusyCounts, ProfileOnboardingState, PublicProfileState } from "../../../models/profiles/public-profile.js";
import type { DashboardClient } from "../../client/index.js";
import { DashboardClientError } from "../../client/errors.js";
import { confirmRequest, draftRequired, profileFailureSentence, reenrolFailure, reenrolWait, scopeReplaced, validateOnboarding, type ServedOnboardingPort } from "./onboarding-model.js";
import { errorCode, failedState } from "./onboarding-profile-state.js";
import { everySecond } from "./onboarding-session-model.js";

type ReenrolScope = {
  client: DashboardClient; operationId: string | undefined; profileId: string | undefined; enabled: boolean;
  pending: "duo-switch" | "duo-cancel" | undefined; closing: boolean; closed: boolean; revision: number; counts: ProfileBusyCounts | undefined;
};
type SwitchState = { scope: ReenrolScope; feedback?: string | undefined; switching: boolean; waiting: boolean };
type Finish = (action: "complete" | "cancel", automatic?: boolean) => Promise<PublicProfileState>;
type ReenrolView = Readonly<{ setDraft: (draft: DuoReenrolState | undefined) => void; setUnavailable: (value: boolean) => void; setSwitchState: Dispatch<SetStateAction<SwitchState | undefined>> }>;

const asDraft = (state: DuoReenrolState): ProfileOnboardingState => ({ ...state, state: PROFILE_ONBOARDING_STATE });
const waitError = (error: unknown): boolean => PROFILE_WAIT_CODES.has(errorCode(error) ?? "");
const settled = (scope: ReenrolScope, feedback: string): SwitchState => ({ scope, switching: false, waiting: scope.pending !== undefined, feedback });

function useReenrolFinish(scope: ReenrolScope, current: () => boolean, { setDraft, setSwitchState }: ReenrolView) {
  return useCallback<Finish>(async (action, automatic = false) => {
    const { client, operationId } = scope;
    if (!current() || operationId === undefined || scope.closing) throw scopeReplaced();
    const complete = action === "complete", operation = complete ? "duo-switch" : "duo-cancel";
    scope.closing = true;
    scope.revision++;
    scope.pending = undefined;
    if (complete) setSwitchState(previous => previous?.scope === scope ? { ...previous, switching: true } : { scope, switching: true, waiting: false });
    let feedback: string | undefined;
    const refuse = (result: Parameters<typeof profileFailureSentence>[0]) => {
      if (profilePendingStep(operation, result) === "wait") {
        scope.pending = operation;
        scope.counts = result.busyCounts ?? scope.counts;
        feedback = reenrolWait(operation, scope.counts);
      } else if (complete) feedback = profileFailureSentence(result);
      return Object.assign(new Error(result.code), { code: result.code });
    };
    const send = async () => {
      const result = await (complete ? client.commitProfileDuoReenrol({ operationId }) : client.cancelProfileDuoReenrol({ operationId }));
      if (!current()) throw scopeReplaced();
      if (failedState(result)) throw refuse(result);
      if (result.state !== "active" || result.profileId !== scope.profileId || result.duoState !== "ready") throw scopeReplaced();
      scope.closed = true;
      setDraft(undefined);
      return result;
    };
    try {
      return await send();
    } catch (error) {
      const message = feedback ?? reenrolFailure(error), shown = scope.pending !== undefined || complete;
      if (current()) setSwitchState(shown || automatic ? settled(scope, shown ? message : `Duo setup not cancelled. ${message}`) : undefined);
      throw error;
    } finally {
      scope.closing = false;
    }
  }, [scope, current, setDraft, setSwitchState]);
}

function useReenrolPoll(scope: ReenrolScope, current: () => boolean, finish: Finish, { setDraft, setUnavailable, setSwitchState }: ReenrolView) {
  useEffect(() => {
    const { client, operationId } = scope;
    if (operationId === undefined) return;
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
        if (next.profileId !== scope.profileId) {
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
  if (!current() || scope.closing) throw scopeReplaced();
  const revision = ++scope.revision;
  const next = await action();
  if (!current() || scope.revision !== revision || next.profileId !== scope.profileId) throw scopeReplaced();
  setDraft(next);
  return asDraft(next);
}

async function beginReenrol(client: DashboardClient, current: () => boolean, setUnavailable: ReenrolView["setUnavailable"], setDraft: ReenrolView["setDraft"]): Promise<string | undefined> {
  try {
    const next = await client.beginProfileDuoReenrol();
    if (current()) {
      setUnavailable(false);
      setDraft(next);
    }
    return undefined;
  } catch (error) {
    return reenrolFailure(error);
  }
}

export function useDuoReenrol(client: DashboardClient, enabled: boolean) {
  const [loaded, setLoaded] = useState<{ client: DashboardClient; draft: DuoReenrolState }>();
  if (!enabled && loaded !== undefined) setLoaded(undefined);
  const state = enabled && loaded?.client === client ? loaded.draft : undefined;
  const [unavailable, setUnavailable] = useState(false);
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const operationId = state?.operationId, profileId = state?.profileId;
  const scope = useMemo<ReenrolScope>(
    () => ({ client, operationId, profileId, enabled, pending: undefined, closing: false, closed: false, revision: 0, counts: undefined }),
    [client, operationId, profileId, enabled],
  );
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const current = useCallback(() => live.current && enabled && currentScope.current === scope && !scope.closed, [enabled, scope]);
  const [switchState, setSwitchState] = useState<SwitchState>();
  const setDraft = useCallback((draft: DuoReenrolState | undefined) => setLoaded(draft && { client, draft }), [client]);
  const view = { setDraft, setUnavailable, setSwitchState };
  const finish = useReenrolFinish(scope, current, view);
  useReenrolPoll(scope, current, finish, view);
  const reenrolSwitch = switchState?.scope === scope ? switchState : undefined;
  const port = useMemo<ServedOnboardingPort | undefined>(() => {
    if (state === undefined) return undefined;
    const step = (action: () => Promise<DuoReenrolState>) => reenrolStep(scope, current, setDraft, action);
    const id = { operationId: state.operationId };
    const refused = () => Promise.reject(draftRequired());
    return Object.freeze<ServedOnboardingPort>({ reenrol: true, reenrolSwitch, validate: validateOnboarding, onboarding: asDraft(state), unavailable, authorityScope: scope,
      complete: () => finish("complete"), cancel: () => finish("cancel"),
      cancelDuo: (method, attemptId) => step(() => client.cancelProfileDuoReenrolAttempt({ ...id, method, attemptId })),
      showBrowser: () => step(() => client.showProfileDuoReenrolBrowser(id)),
      reopenBrowser: () => step(() => client.reopenProfileDuoReenrolBrowser({ ...id, generation: state.browser.generation })),
      openPortal: () => step(() => client.openProfileDuoReenrolPortal(id)),
      start: method => step(() => client.startProfileDuoReenrol({ ...id, method })),
      confirmDuo: confirmation => step(() => client.confirmProfileDuoReenrol(confirmRequest(confirmation))),
      resume: refused, submit: refused });
  }, [client, current, finish, reenrolSwitch, setDraft, state, unavailable, scope]);
  return { port,
    begin(this: void): Promise<string | undefined> {
      return beginReenrol(client, current, setUnavailable, setDraft);
    } };
}
