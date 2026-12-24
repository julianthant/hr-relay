import { TriangleAlert } from "lucide-react";
import { Suspense, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { operatorFailureSentence } from "../../models/failures/error-catalog.js";
import { unreadableSaveMessage } from "../../models/runtime/dashboard-control.js";
import { Button, EmptyState, FailureNotice } from "../ds/ui.js";
import { REOPEN_RELAY, startupNeedsRestart, startupProblem } from "./startup/startup-gate.js";
import { StartupLoading } from "../surfaces/shell/startup-loading.js";
import { CodeLoading } from "../lib/code-loading.js";
import { preloadable } from "../lib/preloadable.js";
import { DeleteAccountControl } from "../surfaces/settings/general/ui-settings-records-general-paths.js";
import { signInProblems } from "../surfaces/shell/onboarding-model.js";
import { DashboardPageBoundary } from "./dashboard-page-boundary.js";
import { accountPageOf, dashboardScreen, onboardingStep, type DashboardSession } from "./dashboard-session-model.js";
import { deletionNoticeText } from "./deletion-notice-model.js";
import { LoadedApp } from "./loaded-app.js";
import { ViewNavigationProvider } from "./navigation/view-navigation.js";
import { STARTUP_READ_DEADLINE_MS } from "./startup/first-screen.js";
import type { WorkspaceInput } from "./workspace-input.js";

const signInPage = preloadable(() => import("../surfaces/shell/onboarding.js").then(module => module.Onboarding));
const duoSetupPage = preloadable(() => import("../surfaces/shell/onboarding-setup.js").then(module => module.OnboardingSetup));
const Onboarding = signInPage.Component;
const OnboardingSetup = duoSetupPage.Component;

const UNSERVED_START_FAILURE = "Relay did not say why. Wait a minute, then reload.";

type DashboardScreenProps = Omit<WorkspaceInput, "profile" | "boot"> & Readonly<{ session: DashboardSession }>;

function BootFailure({ session }: { session: DashboardSession }) {
  const { startupFailure, bootstrap, profile } = session;
  const code = bootstrap.state === "failed" ? bootstrap.error.code : undefined;
  const reason = startupFailure ?? signInProblems(profile, false).problem
    ?? (profile?.state === "refused" ? startupProblem(profile.code, profile.message) : code === undefined ? UNSERVED_START_FAILURE : startupProblem(code));
  const profileCode = profile?.state === "error" || profile?.state === "refused" ? profile.code
    : profile?.state === "signed-out" && profile.logoutIncomplete ? "PROFILE_LOGOUT_INCOMPLETE" : undefined;
  return <BootFailureNotice reason={reason} restart={startupNeedsRestart(profileCode ?? code)} />;
}

export function BootFailureNotice({ reason, restart = false }: { reason: string; restart?: boolean }) {
  const causeId = useId();
  return (
    <main
      data-mock-ready="failed"
      className="flex min-h-screen items-center justify-center bg-[color:var(--ds-surface-page)] p-[var(--ds-space-loose)]"
    >
      <div role="alert" aria-atomic="true">
        <EmptyState icon={<TriangleAlert aria-hidden />} title="Could not start Relay"
          description={<span id={causeId} data-start-failure-cause="">{reason}</span>}
          action={restart ? undefined : <Button size="sm" variant="secondary" aria-describedby={causeId} onClick={() => window.location.reload()}>Reload</Button>} />
      </div>
    </main>
  );
}

function DeleteAccount({ publicProfile: { accountDeletion, deleteAccount }, onErased }: { publicProfile: DashboardSession["publicProfile"]; onErased: () => void }) {
  if (accountDeletion.state === "idle") return <DeleteAccountControl presentation={{ state: "ready", onConfirm: () => { void deleteAccount(onErased); } }} />;
  if (accountDeletion.state === "deleting") return <DeleteAccountControl presentation={{ state: "deleting" }} />;
  if (accountDeletion.recorded === true) {
    return <DeleteAccountControl presentation={{ state: accountDeletion.state, message: `Relay tries to finish the deletion at the next start. ${REOPEN_RELAY}` }} />;
  }
  if (accountDeletion.recorded === "unknown") {
    return <DeleteAccountControl presentation={{ state: accountDeletion.state, message: startupProblem("PROFILE_ACCOUNT_DELETION_REFUSED") }} />;
  }
  if (accountDeletion.state === "refused" && accountDeletion.unreadableWriteRunId !== undefined) {
    return <DeleteAccountControl presentation={{ state: "refused", message: unreadableSaveMessage("delete your account", accountDeletion.unreadableWriteRunId) }} />;
  }
  const restart = accountDeletion.state === "refused" ? startupNeedsRestart(accountDeletion.code) : accountDeletion.reason === "incomplete";
  const complete = restart || accountDeletion.state === "refused" && accountDeletion.code === "PROFILE_DELETION_SAVE_UNRESOLVED";
  const message = accountDeletion.state === "refused"
    ? accountDeletion.code === "PROFILE_ACCOUNT_DELETION_REFUSED" ? `Account not deleted. ${REOPEN_RELAY}` : operatorFailureSentence(accountDeletion.code)
    : accountDeletion.reason === "pending" ? "Data erasure is still pending."
      : accountDeletion.reason === "incomplete" ? `Workspace closure is incomplete. ${REOPEN_RELAY}`
        : "Relay could not confirm data erasure.";
  return <DeleteAccountControl presentation={{ state: accountDeletion.state, message: complete ? message : `${message} Reload Relay to check the workspace.` }} />;
}

function DeletionNotice({ session: { active, client, publicProfile } }: { session: DashboardSession }) {
  const [failed, setFailed] = useState(false);
  if (active?.deletionNotice === undefined) return null;
  const { deletionNotice, ...current } = active;
  const dismiss = () => {
    client.dismissAccountDeletionNotice(deletionNotice.noticeId).then(() => publicProfile.settleProfile(current), () => setFailed(true));
  };
  return <div className="flex flex-col gap-2 px-[var(--ds-space-base)] pt-[var(--ds-space-base)]">
    <FailureNotice {...deletionNoticeText(deletionNotice)} onDismiss={dismiss} />
    {failed && <FailureNotice sentence="Relay could not dismiss the notice." detail="Try again." />}
  </div>;
}

function profileOf(session: DashboardSession, onErased: () => void, ownsAccountRoute: () => boolean): WorkspaceInput["profile"] {
  const { active, publicProfile, target } = session;
  return { target, accountPage: accountPageOf(session, ownsAccountRoute), deletionNotice: <DeletionNotice session={session} />,
    deleteAccount: active !== undefined ? <DeleteAccount key={`${active.profileId}:${active.epoch}`} publicProfile={publicProfile} onErased={onErased} /> : undefined };
}

function keepRunForDuo(session: DashboardSession, route: DashboardScreenProps["navigation"]["route"]): boolean {
  return session.boot !== undefined && route.start && route.settingsFrom === "run";
}

function SetupPage({ children }: { children: ReactNode }) {
  return <DashboardPageBoundary resetKey="" onRecover={() => window.location.reload()}>
    <Suspense fallback={<><StartupLoading /><CodeLoading deadlineMs={STARTUP_READ_DEADLINE_MS} /></>}>{children}</Suspense>
  </DashboardPageBoundary>;
}

export function DashboardScreen({ session, ...workspace }: DashboardScreenProps) {
  const { publicProfile, duoReenrol, boot } = session, { route, setRoute } = workspace.navigation;
  const currentRoute = useRef(route);
  currentRoute.current = route;
  const openDashboard = (): void => setRoute({ start: false });
  const screen = dashboardScreen(session, route);
  const starting = screen === "startup";
  useEffect(() => {
    if (starting) return;
    for (const page of [signInPage, duoSetupPage]) page.preload().catch((error: unknown) => { window.reportError(error); });
  }, [starting]);
  const keepLaunch = screen === "duo-reenrol" && keepRunForDuo(session, route);
  const port = duoReenrol.port ?? publicProfile.port;
  const draft = port.onboarding;
  const duoSetup = <SetupPage><OnboardingSetup key={draft && `${draft.profileId}:${draft.operationId}`} page="fast" port={port} /></SetupPage>;
  switch (keepLaunch ? "workspace" : screen) {
    case "invalid-link":
      return <EmptyState title="Invalid navigation link" description="This link is not valid." action={<Button onClick={openDashboard}>Open dashboard</Button>} />;
    case "duo-reenrol": case "duo-setup":
      return duoSetup;
    case "startup":
      return <StartupLoading />;
    case "profile-onboarding":
      return <SetupPage><Onboarding step={onboardingStep(session)} port={publicProfile.port}
        {...signInProblems(session.profile, publicProfile.failure, publicProfile.signInRefusal)}
        onCancelled={openDashboard} onDashboard={openDashboard} /></SetupPage>;
    case "boot-failure":
      return <BootFailure session={session} />;
    case "workspace":
      return boot === undefined ? null : <StartupLoading startDeadline={session.owner?.startDeadline}>
        <ViewNavigationProvider route={route} setRoute={setRoute}>
          <DashboardPageBoundary resetKey={JSON.stringify(route)} onRecover={() => setRoute({ start: false }, "replace")}>
            <LoadedApp {...workspace} profile={{
              ...profileOf(session, openDashboard, () => currentRoute.current === route),
              duoSetup: keepLaunch ? duoSetup : undefined,
            }} boot={boot} />
          </DashboardPageBoundary>
        </ViewNavigationProvider>
      </StartupLoading>;
  }
}
