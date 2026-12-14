import { operatorFailureSentence } from "../../models/failures/error-catalog.js";
import { Button, EmptyState, FailureNotice } from "../ds/ui.js";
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

function BootFailure({ code }: { code: string | undefined }) {
  return (
    <main
      data-mock-ready="failed"
      className="flex min-h-screen items-center justify-center bg-[color:var(--ds-surface-page)] p-[var(--ds-space-loose)]"
    >
      <div className="w-full max-w-[560px]">
        <FailureNotice sentence="Couldn't start Relay."
          action={{ label: "Reload", onClick: () => window.location.reload() }} />
        <p data-start-failure-cause="" className="mt-2 px-3 text-[12px] leading-[18px] text-ui-muted">{code === undefined ? UNSERVED_START_FAILURE : operatorFailureSentence(code)}</p>
      </div>
    </main>
  );
}

function DeleteAccount({ publicProfile: { accountDeletion, deleteAccount } }: { publicProfile: DashboardSession["publicProfile"] }) {
  if (accountDeletion.state === "idle") return <DeleteAccountControl presentation={{ state: "ready", onConfirm: () => { void deleteAccount(); } }} />;
  if (accountDeletion.state === "deleting") return <DeleteAccountControl presentation={{ state: "deleting" }} />;
  const code = accountDeletion.state === "uncertain" ? "PROFILE_ACCOUNT_DELETION_REFUSED" : accountDeletion.code;
  return <DeleteAccountControl presentation={{ state: accountDeletion.state, message: operatorFailureSentence(code) }} />;
}

function profileOf(session: DashboardSession): WorkspaceInput["profile"] {
  const { active, publicProfile, target } = session;
  return { target, onLogout: publicProfile.logout, accountPage: accountPageOf(session),
    deleteAccount: active?.duoState === "ready" ? <DeleteAccount key={`${active.profileId}:${active.epoch}`} publicProfile={publicProfile} /> : undefined };
}

export function DashboardScreen({ session, ...workspace }: DashboardScreenProps) {
  const { publicProfile, duoReenrol, startup, active, boot, bootstrap } = session, { route, setRoute } = workspace.navigation;
  const openDashboard = (): void => setRoute({ start: false });
  switch (dashboardScreen(session, route)) {
    case "invalid-link":
      return <EmptyState title="Invalid navigation link" description="The view parameters are invalid. Open the dashboard to recover." action={<Button onClick={openDashboard}>Open dashboard</Button>} />;
    case "duo-reenrol": case "duo-setup":
      return <OnboardingSetup page="fast" port={duoReenrol.port ?? publicProfile.port} />;
    case "startup":
      return <StartupLoading />;
    case "sign-in":
      return <Onboarding step={onboardingStep(session, route)} authenticated={active !== undefined} port={publicProfile.port}
        {...signInProblems(session.profile, Boolean(publicProfile.failure) || startup.unavailable, publicProfile.signInRefusal)}
        onStep={onboarding => {
          session.setSignUpChosen(onboarding === "signup");
          setRoute({ start: false, onboarding });
        }} onDashboard={openDashboard} />;
    case "profile-onboarding":
      return <Onboarding step={route.onboarding ?? "login"} port={publicProfile.port} authenticated={active !== undefined}
        onStep={onboarding => setRoute({ start: false, onboarding })} onDashboard={openDashboard} />;
    case "boot-failure":
      return <BootFailure code={bootstrap.state === "failed" ? bootstrap.error.code : undefined} />;
    case "workspace":
      return boot === undefined ? null : <StartupLoading startDeadline={session.owner?.startDeadline}>
        <ViewNavigationProvider route={route} setRoute={setRoute}>
          <DashboardPageBoundary resetKey={JSON.stringify(route)} onRecover={() => setRoute({ start: false }, "replace")}>
            <LoadedApp {...workspace} profile={profileOf(session)} boot={boot} />
          </DashboardPageBoundary>
        </ViewNavigationProvider>
      </StartupLoading>;
  }
}
