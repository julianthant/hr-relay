import { TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button, EmptyState, FailureNotice, Tooltip } from "../ds/ui.js";
import { startupNeedsRestart, startupProblem } from "./startup/startup-gate.js";
import { StartupLoading } from "../surfaces/shell/startup-loading.js";
import { signInProblems } from "../surfaces/shell/onboarding-model.js";
import { accountDeletionControl } from "./account-deletion-model.js";
import { DashboardPageBoundary } from "./dashboard-page-boundary.js";
import { accountPageOf, dashboardScreen, onboardingStep, type DashboardSession } from "./dashboard-session-model.js";
import { deletionNoticeText } from "./deletion-notice-model.js";
import { LoadedApp } from "./loaded-app.js";
import { ViewNavigationProvider } from "./navigation/view-navigation.js";
import type { WorkspaceInput } from "./workspace-input.js";
import { setupScreen, useSetupCode } from "./workspace-signals-model.js";

const SetupScreen = setupScreen.Component;
const SETUP_SCREENS: ReadonlySet<string> = new Set(["duo-reenrol", "duo-setup", "profile-onboarding"]);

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
  const message = reason.replace(/\.$/u, "");
  const cause = message.split(/(?<=\.) /u)[0];
  const summary = restart ? "Quit and reopen Relay" : cause.length > 60 ? "Ask support to check the workspace" : cause;
  const remainder = summary === cause ? reason.slice(summary.length) : ` · ${reason}`;
  const detail = summary === message ? undefined : reason;
  return (
    <main
      data-mock-ready="failed"
      className="flex min-h-screen items-center justify-center bg-[color:var(--ds-surface-page)] p-[var(--ds-space-loose)]"
    >
      <div role="alert" aria-atomic="true">
        <EmptyState icon={<TriangleAlert aria-hidden />}
          title={<span id={causeId} data-start-failure-cause="">
            <Tooltip content={detail} variant="wrap" side="right">
              <span role="heading" aria-level={1} tabIndex={detail ? 0 : undefined} data-start-summary="">Could not start Relay: {summary}</span>
            </Tooltip>
            <span className="sr-only">{remainder}</span>
          </span>}
          action={restart ? undefined : <Button size="sm" variant="secondary" aria-describedby={causeId} onClick={() => window.location.reload()}>Reload</Button>} />
      </div>
    </main>
  );
}

function DeletionNotice({ session: { active, client, publicProfile } }: { session: DashboardSession }) {
  const [failed, setFailed] = useState(false);
  if (active?.deletionNotice === undefined) return null;
  const { deletionNotice, ...current } = active;
  const dismiss = () => {
    client.dismissAccountDeletionNotice(deletionNotice.noticeId).then(() => publicProfile.settleProfile(current), () => setFailed(true));
  };
  return <div className="flex flex-col gap-2 px-[var(--ds-space-base)] pt-[var(--ds-space-base)]">
    <FailureNotice form="row" {...deletionNoticeText(deletionNotice)} onDismiss={dismiss} />
    {failed && <FailureNotice form="row" sentence="Could not dismiss the notice" action={{ label: "Retry", onClick: dismiss }} />}
  </div>;
}

function profileOf(session: DashboardSession, onErased: () => void, ownsAccountRoute: () => boolean): WorkspaceInput["profile"] {
  return { target: session.target, accountPage: accountPageOf(session, ownsAccountRoute), deletionNotice: <DeletionNotice session={session} />,
    deleteAccount: accountDeletionControl(session, onErased) };
}

function keepRunForDuo(session: DashboardSession, route: DashboardScreenProps["navigation"]["route"]): boolean {
  return session.boot !== undefined && route.start && route.settingsFrom === "run";
}

function setupPage(code: ReturnType<typeof useSetupCode>, page: ReactNode): ReactNode {
  if (code === "ready") return page;
  return code === "failed" ? <BootFailureNotice reason={UNSERVED_START_FAILURE} /> : <StartupLoading />;
}

export function DashboardScreen({ session, ...workspace }: DashboardScreenProps) {
  const { publicProfile, duoReenrol, boot } = session, { route, setRoute } = workspace.navigation;
  const currentRoute = useRef(route);
  currentRoute.current = route;
  const openDashboard = (): void => setRoute({ start: false });
  const screen = dashboardScreen(session, route);
  const setupCode = useSetupCode(SETUP_SCREENS.has(screen));
  const keepLaunch = screen === "duo-reenrol" && keepRunForDuo(session, route);
  const settled = screen !== "startup";
  const { releasePrestart } = session;
  useEffect(() => {
    if (!settled || releasePrestart === undefined) return;
    let current = true;
    queueMicrotask(() => { if (current) releasePrestart(); });
    return () => { current = false; };
  }, [settled, releasePrestart]);
  const port = duoReenrol.port ?? publicProfile.port;
  const draft = port.onboarding;
  const duoSetup = setupPage(setupCode, <SetupScreen key={draft && `${draft.profileId}:${draft.operationId}`} port={port} />);
  switch (keepLaunch ? "workspace" : screen) {
    case "invalid-link":
      return <EmptyState title="Invalid navigation link" description="This link is not valid." action={<Button onClick={openDashboard}>Open dashboard</Button>} />;
    case "duo-reenrol": case "duo-setup":
      return duoSetup;
    case "startup":
      return <StartupLoading />;
    case "profile-onboarding":
      return setupPage(setupCode, <SetupScreen port={publicProfile.port} signIn={{ step: onboardingStep(session), onDashboard: openDashboard,
        ...signInProblems(session.profile, publicProfile.failure, publicProfile.signInRefusal) }} />);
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
