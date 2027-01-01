import "../surfaces/shared/codex-text.css";
import { Suspense, useEffect, type ReactNode } from "react";
import { Skeleton } from "../ds/ui.js";
import { LoadingRegion, SettingsRowsSkeleton } from "../surfaces/shared/loading/loading.js";
import { CodeLoading } from "../lib/code-loading.js";
import { preloadable } from "../lib/preloadable.js";
import { AppearanceSettings } from "../surfaces/settings/general/appearance-settings.js";
import { SETTINGS_DATA_SECTION_IDS, SETTINGS_GEAR_ID } from "../surfaces/settings/settings-model.js";
import { PanelBoundary } from "../surfaces/shared/panel-boundary.js";
import { DateCheckNotice } from "./connection-notices.js";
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

function openingReportDay({ requested, inboxDay, state, inboxState }: Workspace["dayView"]) {
  const frame = (requested === undefined ? inboxState : state).day;
  return frame.state === "loading" && frame.kept === undefined ? requested ?? inboxDay : undefined;
}

function dataContentOf(workspace: Workspace, section: string | undefined): ReactNode {
  const { catalog: { composition, workflowCatalog }, commandScope: { client }, dayView, route, setRoute, navigation: { selectRun } } = workspace;
  if (section === "records") return <DailyRecords onOpenRun={selectRun} />;
  if (section === "activity") {
    const { today, dateCheck, clock } = dayView;
    const range = route.activity ?? "";
    const hold = dateCheck !== "idle"
      ? <div className="grid min-h-32 place-items-center"><DateCheckNotice failed={dateCheck === "failed"} retry={clock.retry} /></div>
      : undefined;
    return <ActivityReport client={client} today={today} useReport={composition.useActivityReport}
      workflowSources={composition.sources} range={range} hold={hold} openingDay={openingReportDay(dayView)} routed
      onRange={(next, activityPeriods) => setRoute(current => ({ ...current, settings: "activity", activity: next,
        view: { ...current.view, activityPeriods, activityBrowse: undefined, activityOrigin: undefined } }))} />;
  }
  return section === "explorer" ? <div className="codex-text"><WorkflowExplorer catalog={workflowCatalog} client={client} startingWorkflow={route.explore} /></div> : undefined;
}

function sectionRoute({ route, rows }: Workspace, next: string, settingsTarget: string | undefined): AppRouteState {
  return { ...routeWithoutTakeovers(route), settings: next, settingsTarget, view: sectionView(route, next),
    ...(route.settingsFrom === undefined ? {} : { settingsFrom: route.settingsFrom }),
    ...(next === "activity" ? { activity: "" } : next === "explorer" ? { explore: rows.activeWorkflowId } : {}) };
}

function RecordsLoading() {
  return <div className="mt-2">
    <div className="flex h-8 items-center justify-end"><Skeleton className="w-40" /></div>
    <div className="mt-2 pt-9">{Array.from({ length: 8 }, (_, index) =>
      <div key={index} className="flex h-10 items-center justify-between pl-12 pr-3">
        <Skeleton className="w-32" /><Skeleton className="w-24" /><Skeleton className="w-20" /><Skeleton className="w-14" />
      </div>)}</div>
  </div>;
}

function PageLoading({ section }: { section: string | undefined }) {
  const records = section === "records";
  const report = section !== undefined && SETTINGS_DATA_SECTION_IDS.has(section);
  return <CodeLoading deadlineMs={STARTUP_READ_DEADLINE_MS}>
    <LoadingRegion label="Loading page" className="mx-auto w-full max-w-[828px]">
      <div className="flex h-[var(--ds-settings-title-lh)] items-center justify-between">
        <Skeleton className="h-6 w-32" />
        {report && !records && <Skeleton className="h-7 w-32" />}
      </div>
      {report ? <>
        {section !== "explorer" && <Skeleton className={records ? "mt-6 h-8" : "mt-6 h-7 w-60"} />}
        {records && <RecordsLoading />}
      </> : <div className="mt-[var(--ds-settings-heading-content)]"><SettingsRowsSkeleton rows={4} /></div>}
    </LoadingRegion>
  </CodeLoading>;
}

function SettingsTakeover({ workspace, profile, appearance }: TakeoverProps) {
  const { boot, route, setRoute, takeover, closeTakeoverTo, toast, navigation: { selectRun, onSettingsExitGuardChange } } = workspace;
  const { pending, searchTarget, backToRun } = settingsArrival(route, workspace.revealed);
  const accountPage = pending && profile.accountPage ? { ...profile.accountPage, returnFocus: undefined } : profile.accountPage;
  const section = dataSectionOf(workspace), dataContent = dataContentOf(workspace, section);
  const passThrough = <SettingsPassThrough onExitGuardChange={onSettingsExitGuardChange} />;
  const loading = <PageLoading section={section} />;
  return <PanelBoundary resetKey={route.settings ?? takeover} sentence="Could not open Settings" className="m-4" failed={passThrough}>
    <Suspense fallback={<>{passThrough}<div className="ml-[var(--ds-settings-sidebar-width)] flex-1 px-7 pt-8">{loading}</div></>}>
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
        save={{ onSaved: notice => toast({ tone: "success", ...notice }) }}
        onOpenRun={selectRun}
        appearance={<AppearanceSettings {...appearance} />}
        dataContent={dataContent === undefined ? undefined : <Suspense fallback={loading}>{dataContent}</Suspense>}
      />
    </Suspense>
  </PanelBoundary>;
}

export function DashboardTakeovers({ children, ...takeover }: TakeoverProps & Readonly<{ children: ReactNode }>) {
  const { workspace } = takeover;
  useEffect(() => {
    const pages = workspace.pageCovered ? [dailyRecords, activityReport, workflowExplorer] : [settingsPage];
    for (const page of pages) page.preload().catch((error: unknown) => { window.reportError(error); });
  }, [workspace.pageCovered]);
  if (workspace.pageCovered) return <SettingsTakeover {...takeover} />;
  return children;
}
