import type { QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import type { RunDetailWire } from "../../../models/dashboard/run-detail.js";
import type { NotificationTarget } from "../../../models/notifications/notification-target.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { DashboardClient } from "../../client/index.js";
import { routeWithoutTakeovers, type AppRouteState } from "./url-state.js";

export const notificationTargetUnavailable = () => formatErrorCatalogFailure(createErrorCatalogFailure("NOTIFICATION_TARGET_UNAVAILABLE", {})).text;

export type RunNavigation = Readonly<{ state: "ready"; route: AppRouteState; workflowId?: string }>
  | Readonly<{ state: "refused"; message: string }>;

type RunTarget = Extract<NotificationTarget, { kind: "run" | "failure" }>;
type NavigationClient = Pick<DashboardClient, "dashboardDay" | "runDetail" | "runSection"> & {
  waitForReveal?: () => Promise<void>;
};

function visibilityChange(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const wake = () => {
      signal.removeEventListener("abort", wake);
      document.removeEventListener("visibilitychange", wake);
      resolve();
    };
    signal.addEventListener("abort", wake, { once: true });
    document.addEventListener("visibilitychange", wake, { once: true });
  });
}

export function notificationRunReads(client: NavigationClient, controller: AbortController, current: () => boolean): NavigationClient {
  const { signal } = controller;
  const wait = async () => {
    while (!signal.aborted && current() && document.visibilityState === "hidden") await visibilityChange(signal);
    if (!current()) controller.abort();
  };
  async function read<T>(start: () => Promise<T>): Promise<T> {
    if (document.visibilityState === "hidden") await wait();
    if (!current()) controller.abort();
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([start(), cancelled.promise]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  return {
    waitForReveal: async () => {
      await wait();
      signal.throwIfAborted();
    },
    dashboardDay: day => read(() => client.dashboardDay(day, signal, wait)),
    runDetail: id => read(() => client.runDetail(id, signal)),
    runSection: (id, section) => read(() => client.runSection(id, section, { signal })),
  };
}

const refuse = (): RunNavigation => ({ state: "refused", message: notificationTargetUnavailable() });

export function runDetailMatches(detail: RunDetailWire, row: QueueSurfaceWire): boolean {
  return detail.runId === row.runId && detail.header.runId === row.runId && detail.header.workflowId === row.workflowId
    && detail.header.traceId === row.traceId && detail.header.attempt === row.attempt && detail.rowRevision === row.rowRevision && detail.panelKind === row.panelKind;
}

async function failureMatches(client: NavigationClient, target: Extract<RunTarget, { kind: "failure" }>, detail: RunDetailWire, row: QueueSurfaceWire): Promise<boolean> {
  if (!detail.availableSections.includes("failure")) return false;
  const section = await client.runSection(target.runId, "failure");
  if (section.section !== "failure" || section.payload.state !== "available") return false;
  const failure = section.payload.value;
  return failure.failureId === target.failureId && failure.runId === target.runId && failure.traceId === row.traceId
    && failure.attempt === row.attempt && failure.workflowId === row.workflowId;
}

function readyRoute(target: RunTarget, route: AppRouteState, workflowId: string): RunNavigation {
  const logFailure = target.kind === "failure" ? { runId: target.runId, failureId: target.failureId } : undefined;
  return { state: "ready", workflowId, route: { ...routeWithoutTakeovers(route), start: false, day: target.day, run: target.runId, section: "logs",
    view: { ...route.view, preview: null, mockRun: undefined, records: undefined, workflow: workflowId, logFailure } } };
}

async function verifiedDetail(client: NavigationClient, target: RunTarget, row: QueueSurfaceWire, eligible: () => boolean): Promise<boolean> {
  const detail = await client.runDetail(target.runId);
  if (!runDetailMatches(detail, row)) return false;
  if (client.waitForReveal) await client.waitForReveal();
  if (!eligible()) return false;
  if (target.kind === "run") return true;
  if (!await failureMatches(client, target, detail, row)) return false;
  if (client.waitForReveal) await client.waitForReveal();
  return eligible();
}

export async function resolveRunNavigation(client: NavigationClient,
  target: NotificationTarget, route: AppRouteState, canSelectWorkflow: (id: string, row: QueueSurfaceWire) => boolean): Promise<RunNavigation> {
  if (target.kind === "archive") return { state: "refused", message: formatErrorCatalogFailure(createErrorCatalogFailure("NOTIFICATION_ARCHIVE_RETIRED", {})).text };
  if (target.kind !== "run" && target.kind !== "failure") return refuse();
  try {
    const day = await client.dashboardDay(target.day);
    const row = day.queueSurfaces.find(item => item.runId === target.runId);
    if (day.day !== target.day || row === undefined) return refuse();
    const eligible = () => canSelectWorkflow(row.workflowId, row);
    if (client.waitForReveal) await client.waitForReveal();
    if (!eligible() || !await verifiedDetail(client, target, row, eligible)) return refuse();
    return readyRoute(target, route, row.workflowId);
  } catch {
    return refuse();
  }
}
