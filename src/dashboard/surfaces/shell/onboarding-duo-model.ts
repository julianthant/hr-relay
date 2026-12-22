import { useEffect, useRef, useState } from "react";
import { PROFILE_ONBOARDING_STATE } from "../../../models/profiles/public-profile.js";
import type { ProfileOnboardingMethod, PublicProfileState } from "../../../models/profiles/public-profile.js";
import { DashboardClientError } from "../../client/errors.js";
import { profileFailureSentence, reenrolFailure, type DuoConfirmationScope, type ServedOnboardingPort } from "./onboarding-model.js";
import { errorCode, failedState, sameDraft } from "./onboarding-profile-state.js";

const DUO_STILL_WAITING_MS = 10_000;

export function useStillWaiting(key: string | undefined): boolean {
  const [still, setStill] = useState<string>();
  useEffect(() => {
    if (key === undefined) return;
    const timer = setTimeout(() => setStill(key), DUO_STILL_WAITING_MS);
    return () => clearTimeout(timer);
  }, [key]);
  return key !== undefined && still === key;
}

type DuoBrowserStatus = "launching" | "waiting" | "error";
export function useDuoBrowser(operationId: string | undefined, served: ServedOnboardingPort) {
  const [status, setStatus] = useState<DuoBrowserStatus>("waiting");
  return { status: operationId === undefined ? "error" as const : status, async open(reopen = false) {
    if (!operationId) {
      setStatus("error");
      return;
    }
    setStatus("launching");
    try {
      const result = await (reopen ? served.reopenBrowser() : served.showBrowser());
      setStatus(result.state === PROFILE_ONBOARDING_STATE ? "waiting" : "error");
    } catch {
      setStatus("error");
    }
  } };
}

function confirmationMatches(port: ServedOnboardingPort | undefined, method: ProfileOnboardingMethod, generation: number, scope: DuoConfirmationScope): boolean {
  const active = port?.onboarding, attempt = active?.methods[scope.method];
  return !port?.unavailable && port?.authorityScope === scope.authorityScope && generation === scope.generation && method === scope.method
    && sameDraft(active, scope) && attempt?.state === "pending" && attempt.attemptId === scope.attemptId;
}

type SetupAction = "portal" | "setup";

function refusedHttp(error: unknown): boolean {
  if (!(error instanceof DashboardClientError) || error.kind !== "http") return false;
  const { status } = error;
  return status !== undefined && status >= 400 && status < 500;
}

function actionFailure(action: SetupAction, result?: PublicProfileState, error?: unknown): string {
  if (action === "setup") return "Relay could not confirm the Duo setup action. Check the setup status before continuing.";
  const failure = result && failedState(result) ? result : undefined;
  const code = failure?.code ?? errorCode(error);
  const refused = code !== undefined && code !== "COMMAND_OUTCOME_UNCERTAIN" && (failure?.state === "refused" || refusedHttp(error));
  const outcome = refused ? "Relay could not open Duo." : "Relay could not confirm that Duo opened.";
  const reason = failure ? profileFailureSentence(failure) : code === undefined ? "Check the setup browser before continuing." : reenrolFailure(error);
  return `${outcome} ${reason}`;
}

function useSetupRequests(port: ServedOnboardingPort | undefined) {
  const [pending, setPending] = useState<SetupAction>();
  const [failure, setFailure] = useState<string>();
  const generation = useRef(0);
  useEffect(() => {
    const lifetime = generation;
    generation.current++;
    setPending(undefined);
    setFailure(undefined);
    return () => {
      lifetime.current++;
    };
  }, [port?.onboarding?.operationId, port?.onboarding?.profileId, port?.authorityScope]);
  const run = async (action: () => Promise<PublicProfileState>, kind: SetupAction = "setup") => {
    if (pending || !port) return;
    const request = ++generation.current;
    setPending(kind);
    setFailure(undefined);
    try {
      const result = await action();
      if (request === generation.current) {
        const draft = port.onboarding;
        if (!draft || !sameDraft(result, draft)) setFailure(actionFailure(kind, result));
        return result;
      }
    } catch (error) {
      if (request === generation.current) setFailure(actionFailure(kind, undefined, error));
    } finally {
      if (request === generation.current) setPending(undefined);
    }
  };
  return { pending, failure, setFailure, generation, run };
}

type SetupRun = (action: () => Promise<PublicProfileState>) => Promise<PublicProfileState | undefined>;

async function startAttempt(latest: ServedOnboardingPort | undefined, selected: ProfileOnboardingMethod, run: SetupRun, generation: { current: number }): Promise<DuoConfirmationScope | undefined> {
  const active = latest?.onboarding;
  if (!latest || !active || latest.unavailable || active.browser.state !== "open") return;
  const { operationId, profileId } = active;
  const result = active.methods[selected].state === "idle" ? await run(() => latest.start(selected)) : active;
  if (!sameDraft(result, active)) return;
  const { state: started, attemptId } = result.methods[selected];
  if (started !== "pending" || !attemptId) return;
  return { operationId, profileId, method: selected, attemptId, generation: ++generation.current, authorityScope: latest.authorityScope };
}

export function useServedDuoSetup(port?: ServedOnboardingPort) {
  const [method, setMethod] = useState<ProfileOnboardingMethod>("key");
  const { pending, failure, setFailure, generation, run } = useSetupRequests(port);
  const draft = port?.onboarding, attempt = draft?.methods[method], state = attempt?.state;
  const current = useRef({ port, method });
  current.current = { port, method };
  const matchesConfirmation = (scope: DuoConfirmationScope): boolean => confirmationMatches(current.current.port, current.current.method, generation.current, scope);
  return { methods: { key: draft?.methods.key.state === "complete" },
    connected: draft !== undefined && !port?.unavailable, pending, failure, listening: pending === "setup" || state === "pending",
    method, matchesConfirmation,
    setMethod(next: ProfileOnboardingMethod) {
      if (next !== current.current.method) generation.current++;
      setMethod(next);
    },
    dismissConfirmation(scope: DuoConfirmationScope) { if (scope.generation === generation.current) generation.current++; },
    returnToParent() {
      const opener = window.opener as WindowProxy | null;
      opener?.focus();
    },
    cancel() {
      const attemptId = attempt?.attemptId;
      if (port && attemptId) void run(() => port.cancelDuo(method, attemptId));
    },
    open(capture: boolean) {
      if (!port || !draft || port.unavailable || draft.browser.state !== "open") return;
      if (!capture) {
        void run(() => port.openPortal(), "portal");
        return;
      }
      if (state === "idle") void run(() => port.start(method));
    },
    start: (selected: ProfileOnboardingMethod) => startAttempt(current.current.port, selected, run, generation),
    confirm(scope: DuoConfirmationScope) {
      if (!matchesConfirmation(scope)) {
        setFailure(actionFailure("setup"));
        return;
      }
      const latest = current.current.port;
      if (latest) void run(() => latest.confirmDuo(scope));
    },
  };
}
