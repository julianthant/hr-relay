import { operatorFailureSentence } from "../../models/failures/error-catalog.js";
import { Button, EmptyState, FailureNotice } from "../ds/ui.js";
import { startupProblem } from "./startup/startup-gate.js";
import { StartupLoading } from "../surfaces/shell/startup-loading.js";
import { DeleteAccountControl } from "../surfaces/settings/general/ui-settings-records-general-paths.js";
import { signInProblems } from "../surfaces/shell/onboarding-model.js";
import { OnboardingSetup } from "../surfaces/shell/onboarding-setup.js";
import { Onboarding } from "../surfaces/shell/onboarding.js";
import { DashboardPageBoundary } from "./dashboard-page-boundary.js";
import { accountPageOf, dashboardScreen, onboardingStep, type DashboardSession } from "./dashboard-session-model.js";
import { LoadedApp } from "./loaded-app.js";
import { ViewNavigationProvider } from "./navigation/view-navigation.js";
import type { WorkspaceInput } from "./workspace-input.js";

const UNSERVED_START_FAILURE = "Relay did not say why. Wait a minute, then reload.";

type DashboardScreenProps = Omit<WorkspaceInput, "profile" | "boot"> & Readonly<{ session: DashboardSession }>;

function BootFailure({ session }: { session: DashboardSession }) {
  const { startupFailure, bootstrap, profile } = session;
  const code = bootstrap.state === "failed" ? bootstrap.error.code : undefined;
  const reason = startupFailure ?? signInProblems(profile, false).problem
    ?? (profile?.state === "refused" ? startupProblem(profile.code, profile.message) : code === undefined ? UNSERVED_START_FAILURE : startupProblem(code));
  return <BootFailureNotice reason={reason} />;
}

export function BootFailureNotice({ reason }: { reason: string }) {
  return (
    <main
      data-mock-ready="failed"
      className="flex min-h-screen items-center justify-center bg-[color:var(--ds-surface-page)] p-[var(--ds-space-loose)]"
    >
      <div className="w-full max-w-[560px]">
        <FailureNotice sentence="Couldn't start Relay."
          action={{ label: "Reload", onClick: () => window.location.reload() }} />
        <p data-start-failure-cause="" className="mt-2 px-3 text-[12px] leading-[18px] text-ui-muted">{reason}</p>
      </div>
    </main>
  );
}

function DeleteAccount({ publicProfile: { accountDeletion, deleteAccount }, onErased }: { publicProfile: DashboardSession["publicProfile"]; onErased: () => void }) {
  if (accountDeletion.state === "idle") return <DeleteAccountControl presentation={{ state: "ready", onConfirm: () => { void deleteAccount(onErased); } }} />;
  if (accountDeletion.state === "deleting") return <DeleteAccountControl presentation={{ state: "deleting" }} />;
  const message = accountDeletion.state === "refused"
    ? accountDeletion.code === "PROFILE_ACCOUNT_DELETION_REFUSED" ? "Data erasure did not finish." : operatorFailureSentence(accountDeletion.code)
    : accountDeletion.reason === "pending" ? "Data erasure is still pending."
      : accountDeletion.reason === "incomplete" ? "Workspace closure is incomplete. Restart Relay to settle it."
        : "Relay couldn’t confirm data erasure.";
  return <DeleteAccountControl presentation={{ state: accountDeletion.state, message: `${message} Reload Relay to check the workspace.` }} />;
}

function profileOf(session: DashboardSession, onErased: () => void): WorkspaceInput["profile"] {
  const { active, publicProfile, target } = session;
  return { target, accountPage: accountPageOf(session),
    deleteAccount: active !== undefined ? <DeleteAccount key={`${active.profileId}:${active.epoch}`} publicProfile={publicProfile} onErased={onErased} /> : undefined };
}

function keepRunForDuo(session: DashboardSession, route: DashboardScreenProps["navigation"]["route"]): boolean {
  return session.boot !== undefined && route.start && route.settingsFrom === "run";
}

export function DashboardScreen({ session, ...workspace }: DashboardScreenProps) {
  const { publicProfile, duoReenrol, boot } = session, { route, setRoute } = workspace.navigation;
  const openDashboard = (): void => setRoute({ start: false });
  const screen = dashboardScreen(session, route);
  const keepLaunch = screen === "duo-reenrol" && keepRunForDuo(session, route);
  const duoSetup = keepLaunch ? <OnboardingSetup page="fast" port={duoReenrol.port ?? publicProfile.port} /> : undefined;
  switch (keepLaunch ? "workspace" : screen) {
    case "invalid-link":
      return <EmptyState title="Invalid navigation link" description="The view parameters are invalid. Open the dashboard to recover." action={<Button onClick={openDashboard}>Open dashboard</Button>} />;
    case "duo-reenrol": case "duo-setup":
      return <OnboardingSetup page="fast" port={duoReenrol.port ?? publicProfile.port} />;
    case "startup":
      return <StartupLoading />;
    case "profile-onboarding":
      return <Onboarding step={onboardingStep(session)} port={publicProfile.port}
        {...signInProblems(session.profile, publicProfile.failure, publicProfile.signInRefusal)}
        onCancelled={openDashboard} onDashboard={openDashboard} />;
    case "boot-failure":
      return <BootFailure session={session} />;
    case "workspace":
      return boot === undefined ? null : <StartupLoading startDeadline={session.owner?.startDeadline}>
        <ViewNavigationProvider route={route} setRoute={setRoute}>
          <DashboardPageBoundary resetKey={JSON.stringify(route)} onRecover={() => setRoute({ start: false }, "replace")}>
            <LoadedApp {...workspace} profile={{ ...profileOf(session, openDashboard), duoSetup }} boot={boot} />
          </DashboardPageBoundary>
        </ViewNavigationProvider>
      </StartupLoading>;
  }
}
