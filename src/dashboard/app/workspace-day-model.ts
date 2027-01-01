import { useMemo, useRef, useSyncExternalStore } from "react";
import type { DashboardDayWire } from "../../models/dashboard/projection.js";
import { resolveErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import { createServedClock, useClockView } from "../state/served-clock.js";
import { STARTUP_READ_DEADLINE_MS } from "../state/use-bootstrap.js";
import { readWithDeadline } from "../client/read-deadline.js";
import { keptDayFrame, useDashboardDay, type DashboardDayState } from "../state/use-dashboard-day.js";
import type { QueueSurfaceWire } from "../surfaces/queue/queue-model.js";
import { serverLocalDay } from "../surfaces/shell/date-navigation-model.js";
import { resolveDateSelection } from "./navigation/date-state-model.js";
import type { AppRouteState } from "./navigation/url-state.js";
import type { DashboardHarness } from "./workflow-sources.js";
import type { WorkspaceCatalog } from "./workspace-catalog-model.js";
import type { WorkspaceEpoch } from "./workspace-input.js";

type DateSelection = ReturnType<typeof resolveDateSelection>;
export type WorkspaceDay = ReturnType<typeof useWorkspaceDay>;

function dateProblem(selection: DateSelection, today: string): string | undefined {
  if (selection.state === "valid") return undefined;
  return selection.reason === "future" ? `Date ${selection.requested} is after Today (${today}).` : `Invalid date: ${selection.requested || "(empty)"}.`;
}

function requestedDay(selection: DateSelection, { servesRuns, composition }: WorkspaceCatalog): string | undefined {
  return (servesRuns || composition.sessionsHarness === undefined) && selection.state === "valid" ? selection.day : undefined;
}

function servedPanelRun(run: string | undefined, harness: DashboardHarness | undefined, rows: readonly QueueSurfaceWire[] | undefined): string | undefined {
  if (harness?.LogPreview === undefined) return run;
  if (run === undefined || harness.logsChildRows === true) return undefined;
  const row = rows?.find(candidate => candidate.runId === run);
  return row !== undefined && row.parent !== null ? run : undefined;
}

function dayFailureText(resource: DashboardDayState["day"]): string | undefined {
  if (resource.state !== "failed") return undefined;
  const resolution = resolveErrorCatalogFailure(resource.error, "subscription");
  return resolution.state === "resolved" ? resolution.text : resolution.catalogFault.text;
}

function dayFrames(resource: DashboardDayState["day"], day: string): Readonly<{ served?: DashboardDayWire; kept?: DashboardDayWire }> {
  if (resource.state === "loaded") return resource.value.day === day ? { served: resource.value } : {};
  return resource.state === "loading" && resource.kept?.value.day === day ? { kept: resource.kept.value } : {};
}

export function useWorkspaceDay(epoch: WorkspaceEpoch, route: AppRouteState, catalog: WorkspaceCatalog) {
  const { client, bootstrap: boot } = epoch, { harness } = catalog, actorId = boot.actor.id;
  const clock = useMemo(() => createServedClock(boot.serverClock.now, undefined, async () => {
    const { serverClock } = await readWithDeadline(signal => client.bootstrap(signal), "DASHBOARD_READ_FAILED", STARTUP_READ_DEADLINE_MS);
    return serverClock.now;
  }), [boot.serverClock.now, client]);
  const today = useClockView({ ...clock, current: clock.calendarInstant }, boot.serverClock.now, now => serverLocalDay({ ...boot.serverClock, now }));
  const dateCheck = useSyncExternalStore(clock.subscribe, clock.checking, clock.checking);
  const selection = resolveDateSelection(route.day, today);
  const day = selection.state === "valid" ? selection.day : selection.requested;
  const requested = requestedDay(selection, catalog);
  const knownRows = useRef<readonly QueueSurfaceWire[] | undefined>(undefined);
  const priorRows = knownRows.current ?? (requested === undefined ? undefined : keptDayFrame(client, epoch, actorId, requested)?.queueSurfaces);
  const state = useDashboardDay(requested, epoch, actorId, { run: servedPanelRun(route.run, harness, priorRows), onLive: clock.retry });
  const inboxDay = requested === undefined && harness?.useInbox === undefined ? today : undefined;
  const inboxState = useDashboardDay(inboxDay, epoch, actorId, { onLive: clock.retry });
  const resource = state.day;
  const failureText = useMemo(() => dayFailureText(resource), [resource]);
  const { served, kept } = dayFrames(resource, day);
  const shown = served ?? kept;
  knownRows.current = shown?.queueSurfaces;
  return { clock, today, day, dateCheck, checking: route.day === undefined && dateCheck !== "idle",
    valid: selection.state === "valid", problem: dateProblem(selection, today), requested, state, inboxDay, inboxState,
    loading: resource.state === "loading", failed: resource.state === "failed", failureText, served, kept, shown,
    streamDown: state.connection.state === "stopped" || state.connection.state === "reconnecting" };
}
