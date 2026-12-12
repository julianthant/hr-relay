import type { WorkflowSourcePolicy } from "./workflow-sources.js";
import "../surfaces/shared/codex-text.css";
import type { WorkflowCatalogEntry } from "../surfaces/workflows/workflow-catalog-model.js";
import { Suspense,useEffect,type ComponentProps,type ReactNode } from "react";
import { CodeLoading } from "../lib/code-loading.js";
import { preloadable } from "../lib/preloadable.js";
import type { AccountPage } from "../surfaces/settings/account/account-settings.js";
import {
type FrontendBootstrapWire
} from "../../models/dashboard/bootstrap.js";
import type { ActivityReportHook } from "../surfaces/activity/activity.js";
import { AppearanceSettings } from "../surfaces/settings/general/appearance-settings.js";
import type { DemoTheme } from "../ds/ui.js";
import { PanelBoundary } from "../surfaces/shared/panel-boundary.js";
import { STARTUP_READ_DEADLINE_MS } from "./startup/first-screen.js";
import {
RUN_START_DOOR_ID,
type DashboardTakeoverCloseFocusTargetId
} from "./dashboard-app-model.js";
import { SETTINGS_GEAR_ID } from "../surfaces/settings/settings-model.js";
import type { SettingsExitGuard } from "./navigation/navigation-model.js";
import type { RouteSetter } from "./navigation/view-route-model.js";
import {
activeTakeover,
routeWithoutTakeovers,
type AppRouteState
} from "./navigation/url-state.js";
// The pages' code loads with the dashboard, under the startup loader, which waits for a page the URL opens; a failed or stalled load reaches PanelBoundary.
const settingsPage = preloadable(() => import("../surfaces/settings/settings.js").then(module => module.SettingsPage));
const activityReport = preloadable(() => import("../surfaces/activity/activity.js").then(module => module.ActivityReport));
const workflowExplorer = preloadable(() => import("../surfaces/explorer/explorer.js").then(module => module.WorkflowExplorer));
const intakeWorkspace = preloadable(() => import("../surfaces/intake/intake.js").then(module => module.IntakeWorkspace));
const IntakeWorkspace = intakeWorkspace.Component;
const SettingsPage = settingsPage.Component;
const ActivityReport = activityReport.Component;
const WorkflowExplorer = workflowExplorer.Component;
/** Nothing is drafted while the Settings code loads or after it failed, so leaving proceeds. */
function SettingsPassThrough({ onExitGuardChange }: { onExitGuardChange: (guard: SettingsExitGuard | undefined) => void }) {
 useEffect(() => {
   onExitGuardChange(proceed => proceed());
   return () => onExitGuardChange(undefined);
 }, [onExitGuardChange]);
 return null;
}
export function DashboardTakeovers({client,useActivityReport,today,workflowSources,takeover,route,setRoute,boot,workflowCatalog,activeWorkflowId,
 workflowLabelOf,supportsDryRun,closeTakeoverTo,onSettingsExitGuardChange,onSettingsSaved,onSettingsSaveProblem,theme,onToggleTheme,onOpenRun,deleteAccount,accountPage,children}: {
 useActivityReport?: ActivityReportHook; today: string; workflowSources: WorkflowSourcePolicy;
 client: ComponentProps<typeof WorkflowExplorer>["client"];
 takeover: ReturnType<typeof activeTakeover>; route: AppRouteState; setRoute: RouteSetter;
 boot: FrontendBootstrapWire;
 workflowCatalog: readonly WorkflowCatalogEntry[]; activeWorkflowId: string; workflowLabelOf: (id: string) => string;
 deleteAccount?: ReactNode;
 accountPage?: AccountPage;
 onOpenRun: (runId: string, partitionDay: string) => void;
 supportsDryRun: boolean;
 closeTakeoverTo: (target: DashboardTakeoverCloseFocusTargetId,next: AppRouteState) => void;
 onSettingsSaved?: ComponentProps<typeof SettingsPage>["onSaved"];
 onSettingsSaveProblem?: ComponentProps<typeof SettingsPage>["onSaveProblem"];
 onSettingsExitGuardChange: (guard: SettingsExitGuard | undefined) => void; theme: DemoTheme; onToggleTheme: () => void; children: ReactNode;
}) {
 useEffect(() => {
   for (const page of [settingsPage, activityReport, workflowExplorer, intakeWorkspace]) page.preload().catch((error: unknown) => { window.reportError(error); });
 }, []);
 const dataSection = takeover === "settings" ? route.settings
   : takeover === "explore" ? "explorer" : takeover === "archive" || takeover === "activity" ? takeover : undefined;
 const dataContent = dataSection === "activity" ? <ActivityReport client={client} today={today} useReport={useActivityReport} workflowSources={workflowSources} range={route.activity ?? ""} onRange={next => setRoute(current => ({ ...current, settings: "activity", activity: next }))} />
 : dataSection === "explorer" ? <div className="codex-text"><WorkflowExplorer catalog={workflowCatalog} client={client} /></div> : undefined;
 return (takeover === "settings" || takeover === "archive" || dataContent !== undefined ? (
            <PanelBoundary resetKey={route.settings ?? takeover} sentence="Couldn't open Settings." className="m-4" failed={<SettingsPassThrough onExitGuardChange={onSettingsExitGuardChange} />}>
            <Suspense fallback={<><SettingsPassThrough onExitGuardChange={onSettingsExitGuardChange} /><CodeLoading deadlineMs={STARTUP_READ_DEADLINE_MS} /></>}>
            <SettingsPage
              onOpenRun={onOpenRun}
              appearance={<AppearanceSettings theme={theme} onToggleTheme={onToggleTheme} />}
              deleteAccount={deleteAccount}
              accountPage={accountPage}
              section={route.settings ?? dataSection ?? ""}
              searchTarget={route.settingsTarget}
              dataContent={dataContent === undefined ? undefined : <Suspense fallback={<CodeLoading deadlineMs={STARTUP_READ_DEADLINE_MS} />}>{dataContent}</Suspense>}
              actorId={boot.actor.id}
              profileName={boot.actor.label}
              descriptorFingerprint={boot.descriptorHash}
              onSection={(next, settingsTarget) => setRoute({ ...routeWithoutTakeovers(route), settings: next, settingsTarget,
                ...(route.settingsFrom === undefined ? {} : { settingsFrom: route.settingsFrom }),
                ...(next === "activity" ? { activity: "" } : next === "explorer" ? { explore: activeWorkflowId } : {}) })}
              onClose={() => route.settingsFrom === "run" ? setRoute(routeWithoutTakeovers(route)) : closeTakeoverTo(SETTINGS_GEAR_ID, routeWithoutTakeovers(route))}
              backToRun={route.settingsFrom === "run"}
              onExitGuardChange={onSettingsExitGuardChange}
              onSaved={onSettingsSaved}
              onSaveProblem={onSettingsSaveProblem}
            />
            </Suspense>
            </PanelBoundary>
          ) : takeover === "intake" && route.intake !== undefined ? (
             /** The surface owns the same full-bleed `TakeoverFrame` as every other
 * window-replacing view; no shell gutter may sit between frame and column. */
            <Suspense fallback={<CodeLoading deadlineMs={STARTUP_READ_DEADLINE_MS} />}>
            <IntakeWorkspace
              workflowLabel={workflowLabelOf(activeWorkflowId)}
              actorId={boot.actor.id}
              supportsDryRun={
                supportsDryRun
              }
              /** Always a real id, NARROWED rather than defaulted.
 * `activeTakeover` selects this arm off `route.intake` itself */
              sessionId={route.intake}
              onClose={() => closeTakeoverTo(
                RUN_START_DOOR_ID,
                routeWithoutTakeovers(route),
              )}
              onEnqueued={() => setRoute(routeWithoutTakeovers(route))}
            />
            </Suspense>
          ) : children);}
