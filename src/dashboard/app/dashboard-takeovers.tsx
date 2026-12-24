import { settingsProblemToast } from "../surfaces/settings/editor/settings-attempt-model.js";
import "../surfaces/shared/codex-text.css";
import { Suspense, useEffect, type ReactNode } from "react";
import { CodeLoading } from "../lib/code-loading.js";
import { preloadable } from "../lib/preloadable.js";
import { AppearanceSettings } from "../surfaces/settings/general/appearance-settings.js";
import { SETTINGS_GEAR_ID } from "../surfaces/settings/settings-model.js";
import { PanelBoundary } from "../surfaces/shared/panel-boundary.js";
import { RUN_START_DOOR_ID } from "./dashboard-app-model.js";
import type { SettingsExitGuard } from "./navigation/navigation-model.js";
import { routeWithoutTakeovers, type AppRouteState } from "./navigation/url-state.js";
import { STARTUP_READ_DEADLINE_MS } from "./startup/first-screen.js";
import type { WorkspaceInput } from "./workspace-input.js";
import type { Workspace } from "./workspace-model.js";
import { sectionView, settingsArrival } from "./workspace-navigation-model.js";

const settingsPage = preloadable(() => import("../surfaces/settings/settings.js").then(module => module.SettingsPage));
const activityReport = preloadable(() => import("../surfaces/activity/activity.js").then(module => module.ActivityReport));
const dailyRecords = preloadable(() => import("../surfaces/spreadsheets/design/daily-records.js").then(module => module.DailyRecords));
const workflowExplorer = preloadable(() => import("../surfaces/explorer/explorer.js").then(module => module.WorkflowExplorer));
const intakeWorkspace = preloadable(() => import("../surfaces/intake/intake.js").then(module => module.IntakeWorkspace));
const IntakeWorkspace = intakeWorkspace.Component;
const SettingsPage = settingsPage.Component;
const ActivityReport = activityReport.Component;
const DailyRecords = dailyRecords.Component;
const WorkflowExplorer = workflowExplorer.Component;

type TakeoverProps = Pick<WorkspaceInput, "profile" | "appearance"> & Readonly<{ workspace: Workspace }>;

function SettingsPassThrough({ onExitGuardChange }: { onExitGuardChange: (guard: SettingsExitGuard | undefined) => void }) {
  useEffect(() => {
    onExitGuardChange((proceed, _cancel, current, prepare) => {
      if (prepare === undefined) proceed();
      else void prepare(() => true).then(navigate => {
        if (current?.() !== false) navigate?.();
      });
    });
    return () => onExitGuardChange(undefined);
  }, [onExitGuardChange]);
  return null;
}

function dataSectionOf({ takeover, route }: Workspace): string | undefined {
  if (takeover === "settings") return route.settings;
  if (takeover === "explore") return "explorer";
  return takeover === "archive" || takeover === "activity" ? takeover : undefined;
}

function dataContentOf(workspace: Workspace, section: string | undefined): ReactNode {
  const { catalog: { composition, workflowCatalog }, commandScope: { client }, dayView: { today }, route, setRoute, navigation: { selectRun } } = workspace;
  if (section === "records") return <DailyRecords onOpenRun={selectRun} />;
  if (section === "activity") {
    return <ActivityReport client={client} today={today} useReport={composition.useActivityReport} workflowSources={composition.sources} range={route.activity ?? ""}
      onRange={next => setRoute(current => ({ ...current, settings: "activity", activity: next }))} />;
  }
  return section === "explorer" ? <div className="codex-text"><WorkflowExplorer catalog={workflowCatalog} client={client} startingWorkflow={route.explore} /></div> : undefined;
}

function sectionRoute({ route, rows }: Workspace, next: string, settingsTarget: string | undefined): AppRouteState {
  return { ...routeWithoutTakeovers(route), settings: next, settingsTarget, view: sectionView(route, next),
    ...(route.settingsFrom === undefined ? {} : { settingsFrom: route.settingsFrom }),
    ...(next === "activity" ? { activity: "" } : next === "explorer" ? { explore: rows.activeWorkflowId } : {}) };
}

function SettingsTakeover({ workspace, profile, appearance }: TakeoverProps) {
  const { boot, route, setRoute, takeover, closeTakeoverTo, toast, navigation: { selectRun, onSettingsExitGuardChange } } = workspace;
  const { pending, searchTarget, backToRun } = settingsArrival(route, workspace.revealed);
  const accountPage = pending && profile.accountPage ? { ...profile.accountPage, returnFocus: undefined } : profile.accountPage;
  const section = dataSectionOf(workspace), dataContent = dataContentOf(workspace, section);
  const passThrough = <SettingsPassThrough onExitGuardChange={onSettingsExitGuardChange} />;
  const loading = <CodeLoading deadlineMs={STARTUP_READ_DEADLINE_MS} />;
  return <PanelBoundary resetKey={route.settings ?? takeover} sentence="Could not open Settings" className="m-4" failed={passThrough}>
    <Suspense fallback={<>{passThrough}{loading}</>}>
      <SettingsPage
        navigation={{
          section: route.settings ?? section ?? "",
          searchTarget,
          backToRun,
          onSection: (next, settingsTarget) => setRoute(sectionRoute(workspace, next, settingsTarget)),
          onClose: () => route.settingsFrom === "run" ? setRoute(routeWithoutTakeovers(route)) : closeTakeoverTo(SETTINGS_GEAR_ID, routeWithoutTakeovers(route)),
          onExitGuardChange: onSettingsExitGuardChange,
        }}
        profile={{ actorId: boot.actor.id, profileName: boot.actor.label, descriptorFingerprint: boot.descriptorHash, accountPage, deleteAccount: profile.deleteAccount }}
        save={{ onSaved: notice => toast({ tone: "success", ...notice }), onSaveProblem: problem => toast(settingsProblemToast(problem)) }}
        onOpenRun={selectRun}
        appearance={<AppearanceSettings {...appearance} />}
        dataContent={dataContent === undefined ? undefined : <Suspense fallback={loading}>{dataContent}</Suspense>}
      />
    </Suspense>
  </PanelBoundary>;
}

function IntakeTakeover({ workspace, sessionId }: { workspace: Workspace; sessionId: string }) {
  const { boot, route, setRoute, closeTakeoverTo, activeLabel, catalog, rows } = workspace;
  const inputRun = catalog.startWorkflows.find(flow => flow.workflowId === rows.activeWorkflowId)?.inputRun;
  return <Suspense fallback={<CodeLoading deadlineMs={STARTUP_READ_DEADLINE_MS} />}>
    <IntakeWorkspace
      workflowLabel={activeLabel}
      actorId={boot.actor.id}
      supportsDryRun={inputRun?.state === "present" && inputRun.surface.supportsDryRun === true}
      sessionId={sessionId}
      onClose={() => closeTakeoverTo(RUN_START_DOOR_ID, routeWithoutTakeovers(route))}
      onEnqueued={() => setRoute(routeWithoutTakeovers(route))}
    />
  </Suspense>;
}

export function DashboardTakeovers({ children, ...takeover }: TakeoverProps & Readonly<{ children: ReactNode }>) {
  const { workspace } = takeover, { route } = workspace;
  useEffect(() => {
    for (const page of [settingsPage, dailyRecords, activityReport, workflowExplorer, intakeWorkspace]) page.preload().catch((error: unknown) => { window.reportError(error); });
  }, []);
  if (workspace.pageCovered) return <SettingsTakeover {...takeover} />;
  return workspace.takeover === "intake" && route.intake !== undefined ? <IntakeTakeover workspace={workspace} sessionId={route.intake} /> : children;
}
