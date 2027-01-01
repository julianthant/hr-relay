import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { PROFILE_ONBOARDING_ROUTE_KEY, PROFILE_ONBOARDING_STATE, type PublicProfileState } from "../../models/profiles/public-profile.js";
import type { DashboardClient } from "../client/index.js";
import type { ChatGptAccountQueries } from "../client/queries/chatgpt-account-queries.js";
import { createPersonPreferences, type PersonPreferencesOwner } from "../state/person-preferences-model.js";
import { DashboardAccessContext } from "../state/client-context-model.js";
import { useBootstrap } from "../state/use-bootstrap.js";
import type { AccountPage } from "../surfaces/settings/account/account-settings.js";
import { sameSessionAccount } from "../surfaces/settings/account/account-session.js";
import { createServedChatGptAccountPort } from "../surfaces/settings/general/chatgpt-account-model.js";
import { createServedPreflightOcrPort } from "../surfaces/settings/preflight/preflight-ocr-model.js";
import type { OnboardingStep } from "../surfaces/shell/onboarding-model.js";
import { useDuoReenrol } from "../surfaces/shell/onboarding-reenrol-model.js";
import { usePublicProfileSession } from "../surfaces/shell/onboarding-session-model.js";
import { useRoute, type PopstateRouteHandler } from "./navigation/route-history-model.js";
import type { AppRouteState } from "./navigation/url-state.js";
import { startupDeadlineClient, type StartupDeadline } from "./startup/first-screen.js";
import { startupFailureSentence } from "./startup/startup-gate.js";
import type { WorkspaceNavigationInput } from "./workspace-input.js";

type ActiveProfile = Extract<PublicProfileState, { state: "active" }>;
type ProfileScope = Readonly<{ client: DashboardClient; profileId: ActiveProfile["profileId"] | undefined; epoch: ActiveProfile["epoch"] | undefined }>;
interface AccountOwner {
  readonly scope: ProfileScope;
  readonly port: ReturnType<typeof createServedChatGptAccountPort>;
  readonly ocr: ReturnType<typeof createServedPreflightOcrPort>;
  readonly startDeadline: () => StartupDeadline;
  readonly duoKeys: NonNullable<AccountPage["duoKeys"]>;
}
export type DashboardSession = ReturnType<typeof useDashboardSession>;
type DashboardScreenName = "invalid-link" | "duo-reenrol" | "duo-setup" | "startup" | "profile-onboarding" | "boot-failure" | "workspace";

function useAccountOwner(client: DashboardClient, active: ActiveProfile | undefined) {
  const profileId = active?.profileId, epoch = active?.epoch;
  const target = useMemo(() => profileId === undefined || epoch === undefined ? undefined : { profileId, epoch }, [profileId, epoch]);
  const scope = useMemo<ProfileScope>(() => ({ client, profileId, epoch }), [client, profileId, epoch]);
  const [stored, setStored] = useState<AccountOwner>();
  useEffect(() => {
    if (target === undefined) return;
    let deadline = startupDeadlineClient(client);
    const startDeadline = () => (deadline = deadline.pending() ? deadline : startupDeadlineClient(client, deadline));
    const port = createServedChatGptAccountPort(new Proxy({}, { get: (_, key): unknown => Reflect.get(deadline.client, key) }) as ChatGptAccountQueries);
    const ocr = createServedPreflightOcrPort(client, port);
    setStored({ scope, port, ocr, startDeadline, duoKeys: {
      read: signal => deadline.client.readProfileDuoKeys(target, signal),
      change: change => client.changeProfileDuoKey({ ...target, change }),
    } });
    const close = (event: PageTransitionEvent) => { if (!event.persisted) { ocr.dispose(); port.dispose(); } };
    window.addEventListener("pagehide", close);
    return () => { window.removeEventListener("pagehide", close); ocr.dispose(); port.dispose(); };
  }, [scope, client, target]);
  return { target, owner: stored?.scope === scope ? stored : undefined };
}

export function useDashboardSession(client: DashboardClient) {
  const publicProfile = usePublicProfileSession(client, true);
  const profile = publicProfile.state;
  const active = profile?.state === "active" ? profile : undefined;
  const duoReenrol = useDuoReenrol(client, active !== undefined && publicProfile.accountDeletion.state === "idle", active, publicProfile.settleProfile);
  const startupFailure = startupFailureSentence(profile, publicProfile.failure, publicProfile.refusal);
  const { target, owner } = useAccountOwner(client, active);
  const { resource: bootstrap, releasePrestart } = useBootstrap(target, active !== undefined);
  return { client, publicProfile, profile, active, duoReenrol, startupFailure, bootstrap, releasePrestart, target, owner,
    boot: bootstrap.state === "loaded" ? bootstrap.value : undefined };
}

type RoutingSession = Pick<DashboardSession, "profile"> & Partial<Pick<DashboardSession, "owner" | "releasePrestart">>;

function useStartupRouteHandoff({ profile, owner, releasePrestart }: RoutingSession, [route, setRoute, , claimLaunch]: ReturnType<typeof useRoute>): void {
  const release = owner === undefined ? undefined : releasePrestart;
  useEffect(() => {
    let current = true;
    if (release !== undefined) {
      queueMicrotask(() => {
        if (!current) return;
        queueMicrotask(() => { if (current) release(); });
      });
    }
    if (profile?.state === "active") {
      claimLaunch(`${profile.profileId}:${String(profile.epoch)}`);
      if (!route.viewInvalid && !route.archiveBrowseInvalid) {
        const legacy = new URLSearchParams(window.location.search).get(PROFILE_ONBOARDING_ROUTE_KEY);
        if (route.onboarding !== undefined || route.onboardingSetup !== undefined || legacy === "login" || legacy === "signup" || legacy === "setup") {
          setRoute(current => ({ ...current, onboarding: undefined, onboardingSetup: undefined }), "replace");
        }
      }
    }
    return () => { current = false; };
  }, [profile, route, setRoute, claimLaunch, release]);
}

export function useDashboardRouting(session: RoutingSession): WorkspaceNavigationInput {
  const onPopstateRef = useRef<PopstateRouteHandler | undefined>(undefined);
  const routing = useRoute(onPopstateRef);
  const [route, setRoute, nativeHistory] = routing;
  useStartupRouteHandoff(session, routing);
  return { route, setRoute, onPopstateRef, nativeHistory };
}

export function useSessionPreferences({ client, active }: DashboardSession, preview: PersonPreferencesOwner | undefined): PersonPreferencesOwner {
  const access = useContext(DashboardAccessContext);
  const profileId = active?.profileId, epoch = active?.epoch;
  const mode = active === undefined ? "signed-out" : access === "installed" ? "person" : access;
  const request = useMemo(() => ({ client, profileId, epoch, mode } as const), [client, profileId, epoch, mode]);
  const preferences = useMemo(() => preview ?? createPersonPreferences(request.mode), [request, preview]);
  const previous = useRef(preferences);
  if (previous.current !== preferences) {
    previous.current.clear();
    previous.current = preferences;
  }
  return preferences;
}

export function onboardingStep({ profile }: DashboardSession): OnboardingStep {
  if (profile?.state !== PROFILE_ONBOARDING_STATE) throw new Error("PROFILE_ONBOARDING_DRAFT_REQUIRED");
  return profile.step;
}

export function dashboardScreen(session: DashboardSession, route: AppRouteState): DashboardScreenName {
  const { profile, active, bootstrap } = session;
  if (route.viewInvalid) return "invalid-link";
  if (session.duoReenrol.port !== undefined) return "duo-reenrol";
  if (route.onboardingSetup !== undefined && profile?.state === PROFILE_ONBOARDING_STATE) return "duo-setup";
  if (session.startupFailure !== undefined) return "boot-failure";
  if (profile === undefined) return "startup";
  if (active === undefined) return profile.state === PROFILE_ONBOARDING_STATE ? "profile-onboarding" : "boot-failure";
  if (session.owner === undefined || bootstrap.state === "loading") return "startup";
  return bootstrap.state === "failed" ? "boot-failure" : "workspace";
}

export function accountPageOf({ client, active, owner, duoReenrol, publicProfile }: DashboardSession, ownsAccountRoute: () => boolean): AccountPage | undefined {
  if (active?.account === undefined) return undefined;
  const available = publicProfile.accountDeletion.state === "idle";
  const readAccount = async (signal?: AbortSignal) => sameSessionAccount(await client.readProfileSession(signal), active);
  return { values: active.account, checkingStart: duoReenrol.checkingStart, returnFocus: duoReenrol.returnFocus,
    duoKeys: available ? owner?.duoKeys : undefined, duoNotSetUp: active.duoState === "not-set-up",
    onDuoSetup: !available || active.duoState === "pending" ? undefined : (present, requestExit) => duoReenrol.begin(present, ownsAccountRoute, requestExit),
    details: request => client.changeProfileDetails(request), readAccount: available ? readAccount : undefined };
}
