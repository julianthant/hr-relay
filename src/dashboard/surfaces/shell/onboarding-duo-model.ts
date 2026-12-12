import { useEffect, useRef, useState, type RefObject } from "react";
import { PROFILE_ONBOARDING_STATE } from "../../../models/profiles/public-profile.js";
import type { ProfileOnboardingMethod, ProfileOnboardingState, PublicProfileState } from "../../../models/profiles/public-profile.js";
import type { DuoConfirmationScope, ServedOnboardingPort } from "./onboarding-model.js";

const DUO_STILL_WAITING_MS = 10_000;

export function useWaitStage(key: string | undefined): "waiting" | "still" {
  const [still, setStill] = useState<string>();
  useEffect(() => {
    if (key === undefined) return;
    const timer = setTimeout(() => setStill(key), DUO_STILL_WAITING_MS);
    return () => clearTimeout(timer);
  }, [key]);
  return key !== undefined && still === key ? "still" : "waiting";
}

type DuoBrowserStatus = "launching" | "waiting" | "error";
export function useDuoBrowser(operationId: string | undefined, served: ServedOnboardingPort) {
  const [status, setStatus] = useState<DuoBrowserStatus>("waiting");
  return { status: operationId === undefined ? "error" as const : status, async open(reopen = false) {
    if (!operationId) { setStatus("error"); return; }
    setStatus("launching");
    try { const result = await (reopen ? served.reopenBrowser() : served.showBrowser()); setStatus(result.state === PROFILE_ONBOARDING_STATE ? "waiting" : "error"); }
    catch { setStatus("error"); }
  } };
}

type SetupLatest = { port: ServedOnboardingPort | undefined; method: ProfileOnboardingMethod };

function confirmationMatches(latest: SetupLatest, generation: number, scope: DuoConfirmationScope): boolean {
  const active = latest.port?.onboarding;
  return !latest.port?.unavailable && latest.port?.authorityScope === scope.authorityScope && generation === scope.generation && latest.method === scope.method
    && active?.operationId === scope.operationId && active.profileId === scope.profileId
    && active.methods[scope.method].state === "pending" && active.methods[scope.method].attemptId === scope.attemptId;
}

function setupUnavailable(failed: boolean, port: ServedOnboardingPort | undefined, draft: ProfileOnboardingState | undefined, method: ProfileOnboardingMethod): boolean {
  const state = draft?.methods[method].state;
  return failed || port?.unavailable === true || state === "unknown" || state === "unavailable";
}

type StartContext = { current: RefObject<SetupLatest>; generation: RefObject<number>; run: (action: () => Promise<PublicProfileState>) => Promise<PublicProfileState | undefined> };

async function startSetup({ current, generation, run }: StartContext, selected: ProfileOnboardingMethod): Promise<DuoConfirmationScope | undefined> {
  const latest = current.current.port, active = latest?.onboarding;
  if (!latest || !active || latest.unavailable) return;
  const result = active.methods[selected].state === "idle" ? await run(() => latest.start(selected)) : active;
  if (result?.state !== PROFILE_ONBOARDING_STATE || result.operationId !== active.operationId || result.profileId !== active.profileId) return;
  const attempt = result.methods[selected];
  if (attempt.state !== "pending" || !attempt.attemptId) return;
  return { operationId: result.operationId, profileId: result.profileId, method: selected, attemptId: attempt.attemptId, generation: ++generation.current, authorityScope: latest.authorityScope };
}

export function useServedDuoSetup(port?: ServedOnboardingPort) {
  const [method, setMethod] = useState<ProfileOnboardingMethod>("key");
  const [pending, setPending] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const generation = useRef(0);
  const child = useRef<Window | null>(null);
  const draft = port?.onboarding;
  const current = useRef<SetupLatest>({ port, method }); current.current = { port, method };
  const matchesConfirmation = (scope: DuoConfirmationScope): boolean => confirmationMatches(current.current, generation.current, scope);
  useEffect(() => { const lifetime = generation; generation.current++; setPending(false); setUnavailable(false); return () => { lifetime.current++; child.current?.close(); child.current = null; }; }, [draft?.operationId, port?.authorityScope]);
  const run = async (action: () => Promise<PublicProfileState>) => {
    if (pending || !port) return;
    const request = ++generation.current; setPending(true); setUnavailable(false);
    try {
      const result = await action();
      if (request === generation.current) { setUnavailable(result.state !== PROFILE_ONBOARDING_STATE); return result; }
    }
    catch { if (request === generation.current) setUnavailable(true); }
    finally { if (request === generation.current) setPending(false); }
  };
  return { methods: { key: draft?.methods.key.state === "complete" },
    connected: draft !== undefined && !port?.unavailable, unavailable: setupUnavailable(unavailable, port, draft, method), listening: pending || draft?.methods[method].state === "pending", method, setMethod(next: ProfileOnboardingMethod) { if (next !== current.current.method) generation.current++; setMethod(next); }, matchesConfirmation,
    dismissConfirmation(scope: DuoConfirmationScope) { if (scope.generation === generation.current) generation.current++; },
    returnToParent() { const opener = window.opener as WindowProxy | null; opener?.focus(); },
    cancel() { const attemptId = draft?.methods[method].attemptId; if (port && attemptId) void run(() => port.cancelDuo(method, attemptId)); },
    open(capture: boolean) {
      if (!port || !draft || port.unavailable) return;
      if (!capture) { void run(() => port.openPortal()); return; }
      if (draft.methods[method].state === "idle") void run(() => port.start(method));
    },
    start: (selected: ProfileOnboardingMethod) => startSetup({ current, generation, run }, selected),
    confirm(scope: DuoConfirmationScope) {
      if (!matchesConfirmation(scope)) { setUnavailable(true); return; }
      const latest = current.current.port;
      if (latest) void run(() => latest.confirmDuo(scope));
    },
  };
}
