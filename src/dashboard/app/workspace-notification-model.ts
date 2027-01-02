import { useCallback, useRef, useState, type RefObject } from "react";
import { BulkRunCommandResponseSchema } from "../../rules/commands/commands.js";
import { RunIdSchema } from "../../rules/identity/ids.js";
import { waitForVisibleOutcome } from "../lib/visible-read.js";
import type { NoticeAttempt } from "../state/inbox-control.js";
import type { NotificationDestination } from "../surfaces/notifications/notifications-view-model.js";
import type { QueueSurfaceWire } from "../surfaces/queue/queue-model.js";
import { DASHBOARD_MAIN_REGION_ID } from "../surfaces/settings/settings-model.js";
import type { StatusBucket } from "../surfaces/shell/shell-model.js";
import { BULK_VERB_LABEL, type BulkBatchOutcome } from "./commands/bulk-dispatch.js";
import { notificationRunReads, notificationTargetUnavailable, resolveRunNavigation } from "./navigation/run-navigation.js";
import { routeWithoutTakeovers, type AppRouteState } from "./navigation/url-state.js";
import type { RouteSetter } from "./navigation/view-route-model.js";
import { storedRunWorkflowSource } from "./workflow-sources.js";
import type { WorkspaceCatalog } from "./workspace-catalog-model.js";
import type { WorkspaceScope } from "./workspace-command-scope-model.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { WorkspaceLaunch, WorkspaceNavigation } from "./workspace-navigation-model.js";
import type { WorkspaceRows } from "./workspace-rows-model.js";
import { openResolvedRun } from "./workspace-run-opening.js";
import type { WorkspaceCommands } from "./workspace-shell-command-model.js";
import { workflowUnavailableText } from "./workspace-workflow-model.js";

type Opened = () => void;
type Refused = (message: string) => void;
type OpenIntent = Readonly<{ opened: Opened; refused: Refused; current: () => boolean; cancel: (() => void) | undefined; signal: AbortSignal | undefined }>;
type BulkDestination = Extract<NotificationDestination, { kind: "bulk-result" }>;
type RunDestination = Exclude<NotificationDestination, BulkDestination | { kind: "command-result" | "local-command-result" | "local-bulk-result" | "settings" | "none" | "preview-run" }>;
type NotificationInput = Readonly<{ commandScope: WorkspaceScope; commands: WorkspaceCommands; catalog: WorkspaceCatalog; dayView: WorkspaceDay; rows: WorkspaceRows;
  navigation: WorkspaceNavigation; launch: WorkspaceLaunch; onFilter: (filter: readonly StatusBucket[]) => void;
  routeRef: RefObject<AppRouteState>; setRoute: RouteSetter }>;

export function useBulkResults(initial: BulkBatchOutcome | undefined) {
  const [reviewing, setReviewing] = useState(false);
  const [opened, setOpened] = useState<BulkBatchOutcome | null>(null);
  const [latest, setLatest] = useState<BulkBatchOutcome | null>(initial ?? null);
  const review = useCallback((outcome?: BulkBatchOutcome): void => {
    if (outcome !== undefined) setOpened(outcome);
    setReviewing(true);
  }, []);
  const finishReview = (): void => {
    setReviewing(false);
    if (opened === null) setLatest(null);
    setOpened(null);
  };
  return { reviewing, opened, latest, review, finishReview };
}

function storedBulkOutcome(destination: BulkDestination, rows: readonly QueueSurfaceWire[]): BulkBatchOutcome | undefined {
  const { type, bulkCommandId, requestedCount, results, notAttempted, days } = destination;
  if (type !== "cancel" && type !== "retry" && type !== "resume") return undefined;
  const response = BulkRunCommandResponseSchema.safeParse({ state: "vector", bulkCommandId, type, requestedCount, results });
  if (!response.success) return undefined;
  const title = (runId: string) => rows.find(row => row.runId === runId)?.title ?? "Earlier run";
  return { commandId: bulkCommandId, plan: { verb: type, label: BULK_VERB_LABEL[type], eligible: [],
    skipped: notAttempted.map(runId => ({ runId, title: title(runId) })), skippedReason: "Not attempted", unavailable: [] },
    days: new Map(Object.entries(days)),
    subjects: new Map([...results.map(result => result.runId), ...notAttempted].map(runId => [runId, title(runId)])), response: response.data };
}

function commandResultRun(destination: NotificationDestination): Exclude<NotificationDestination, { kind: "command-result" }> | undefined {
  if (destination.kind !== "command-result") return destination;
  const request = destination.request;
  if (!("target" in request) || !("runId" in request.target) || destination.day === undefined) return undefined;
  return { kind: "run", runId: request.target.runId, day: destination.day };
}

function useNavigationContext({ catalog: { dataSources, workflows }, dayView: { day }, rows: { queueRows, canSelectWorkflowId } }: NotificationInput) {
  const canOpenRegisteredWorkflow = useCallback((id: string, row: QueueSurfaceWire) =>
    storedRunWorkflowSource(row, dataSources) === "unavailable" || workflows.some(flow => flow.id === id), [dataSources, workflows]);
  const context = useRef({ day, rows: queueRows, canOpenRegisteredWorkflow, canSelectWorkflowId });
  context.current = { day, rows: queueRows, canOpenRegisteredWorkflow, canSelectWorkflowId };
  return context;
}

function focusMainNextFrame(): void {
  const main = document.getElementById(DASHBOARD_MAIN_REGION_ID), previous = document.activeElement;
  const openBell = document.querySelector('.notice-bell[aria-expanded="true"]');
  requestAnimationFrame(() => {
    const focused = document.activeElement;
    if (!main?.isConnected || main.closest('[aria-hidden="true"], [inert]')) return;
    if (focused?.closest('[role="dialog"], [role="alertdialog"], [role="menu"]')) return;
    if (openBell === null || [null, document.body, previous, openBell].includes(focused)) main.focus({ preventScroll: true });
  });
}

function useRunDestination(input: NotificationInput, context: ReturnType<typeof useNavigationContext>) {
  const { onFilter, routeRef, setRoute, launch: { controller: { setOpen: setLaunchOpen } }, navigation: { leaveSettings } } = input;
  const { client, scope, currentScope } = input.commandScope, resolveRun = input.catalog.harness?.resolveRun;
  return useCallback((destination: RunDestination, { opened, refused, current, cancel, signal }: OpenIntent): void => {
    const { day, rows, canOpenRegisteredWorkflow, canSelectWorkflowId } = context.current;
    const row = (destination.kind === "run" || destination.kind === "failure") && destination.day === day
      ? rows.find(item => item.runId === destination.runId) : undefined;
    const origin = routeRef.current;
    const active = () => {
      if (current() && currentScope.current === scope && (signal === undefined || document.visibilityState !== "hidden")) return true;
      cancel?.();
      return false;
    };
    const resolveServed = () => resolveRunNavigation(signal === undefined ? client : notificationRunReads(client, signal),
      destination, origin, (id, run) => context.current.canOpenRegisteredWorkflow(id, run));
    const resolveDestination = async () => {
      if (row !== undefined && !canOpenRegisteredWorkflow(row.workflowId, row)) {
        return { state: "refused" as const, message: workflowUnavailableText() };
      }
      return resolveRun === undefined ? resolveServed() : resolveRun(destination, origin, { day, rows, canSelectWorkflowId, resolveServed });
    };
    openResolvedRun({
      resolve: async () => {
        const result = await resolveDestination();
        if (signal !== undefined) await waitForVisibleOutcome(signal);
        return result;
      },
      current: active,
      open: result => {
        if (result.state === "refused") {
          refused(result.message);
          return false;
        }
        focusMainNextFrame();
        setLaunchOpen(false);
        onFilter(["all"]);
        setRoute({ ...result.route, view: { ...result.route.view, queueFilter: ["all"] } });
        opened();
        return true;
      },
      leaveSettings: (proceed, _cancel, current, prepare) => leaveSettings(proceed, cancel, current, prepare),
      settingsOpen: origin.settings !== undefined,
    });
  }, [client, scope, currentScope, context, resolveRun, leaveSettings, routeRef, setRoute, setLaunchOpen, onFilter]);
}

function openSettingsNotice(
  destination: Extract<NotificationDestination, { kind: "settings" }>,
  { leaveSettings, routeRef, setRoute }: Pick<WorkspaceNavigation, "leaveSettings"> & Pick<NotificationInput, "routeRef" | "setRoute">,
  { opened, current, cancel, signal }: Omit<OpenIntent, "refused">,
): void {
  const canOpen = () => current() && (signal === undefined || document.visibilityState !== "hidden");
  leaveSettings(() => {
    if (!canOpen()) return cancel?.();
    setRoute({ ...routeWithoutTakeovers(routeRef.current), settings: destination.section, settingsTarget: destination.target });
    opened();
  }, cancel, canOpen);
}

export function useNotificationOpening(input: NotificationInput, review: ReturnType<typeof useBulkResults>["review"]) {
  const { commands: { commandResults, consumeResult }, navigation: { leaveSettings, popstateRevision }, routeRef, setRoute } = input;
  const context = useNavigationContext(input);
  const openRun = useRunDestination(input, context);
  const requests = useRef(0);
  const cancelPrevious = useRef<(() => void) | undefined>(undefined);
  return useCallback((requested: NotificationDestination, opened: Opened, refused: Refused, attempt?: NoticeAttempt): void => {
    const request = ++requests.current, origin = routeRef.current, historyRevision = popstateRevision.current;
    const cancel = attempt?.ignored, signal = attempt?.signal;
    if (cancelPrevious.current !== cancel) cancelPrevious.current?.();
    cancelPrevious.current = cancel;
    const current = () => (attempt === undefined || !attempt.signal.aborted && attempt.current()) && requests.current === request && routeRef.current === origin
      && popstateRevision.current === historyRevision;
    const destination = commandResultRun(requested);
    if (destination === undefined) { refused(notificationTargetUnavailable()); return; }
    switch (destination.kind) {
      case "local-command-result": {
        const entry = commandResults.find(result => result.id === destination.id);
        if (entry === undefined) { opened(); return; }
        openRun({ kind: "run", runId: RunIdSchema.parse(entry.targetRunId), day: entry.partitionDay }, { current, refused, cancel, signal, opened: () => {
          consumeResult(entry.id);
          opened();
        } });
        return;
      }
      case "local-bulk-result":
        review();
        opened();
        return;
      case "settings":
        return openSettingsNotice(destination, { leaveSettings, routeRef, setRoute }, { opened, current, cancel, signal });
      case "none": return;
      case "preview-run": refused("This sample run is not available."); return;
      case "bulk-result": {
        const outcome = storedBulkOutcome(destination, context.current.rows);
        if (outcome === undefined) refused(notificationTargetUnavailable());
        else {
          review(outcome);
          opened();
        }
        return;
      }
      default: openRun(destination, { opened, refused, current, cancel, signal });
    }
  }, [openRun, context, commandResults, consumeResult, review, leaveSettings, routeRef, setRoute, popstateRevision]);
}
