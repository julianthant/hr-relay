import { useCallback, useRef, useState, type RefObject } from "react";
import { BulkRunCommandResponseSchema } from "../../rules/commands/commands.js";
import { RunIdSchema } from "../../rules/identity/ids.js";
import type { NoticeNavigation } from "../state/inbox-control.js";
import type { NotificationDestination } from "../surfaces/notifications/notifications-view-model.js";
import type { QueueSurfaceWire } from "../surfaces/queue/queue-model.js";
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
type OpenIntent = Readonly<{ controller: AbortController; opened: Opened; refused: Refused; current: () => boolean; cancel: () => void }>;
type BulkDestination = Extract<NotificationDestination, { kind: "bulk-result" }>;
type RunDestination = Exclude<NotificationDestination, BulkDestination | { kind: "command-result" | "local-command-result" | "local-bulk-result" | "settings" | "none" | "preview-run" }>;
type NotificationInput = Readonly<{ commandScope: WorkspaceScope; commands: WorkspaceCommands; catalog: WorkspaceCatalog; dayView: WorkspaceDay; rows: WorkspaceRows;
  navigation: WorkspaceNavigation; launch: WorkspaceLaunch; onFilter: (filter: readonly StatusBucket[]) => void;
  pendingRunFocus: RefObject<AppRouteState | undefined>; routeRef: RefObject<AppRouteState>; setRoute: RouteSetter }>;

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

function watchNavigation(controller: AbortController, current: () => boolean, subscribe: WorkspaceDay["state"]["subscribeQueueRows"]) {
  const check = () => {
    if (!current()) controller.abort();
  };
  const unsubscribe = subscribe(event => {
    if (event === "retired") controller.abort();
    else check();
  });
  const stop = () => {
    window.removeEventListener("popstate", check);
    controller.signal.removeEventListener("abort", stop);
    unsubscribe();
  };
  if (controller.signal.aborted) stop();
  else {
    window.addEventListener("popstate", check);
    controller.signal.addEventListener("abort", stop, { once: true });
  }
  return () => { if (!controller.signal.aborted) stop(); };
}

function useRunDestination(input: NotificationInput, context: ReturnType<typeof useNavigationContext>) {
  const { onFilter, pendingRunFocus, routeRef, setRoute, launch: { controller: { setOpen: setLaunchOpen } }, navigation: { leaveSettings } } = input;
  const { subscribeQueueRows } = input.dayView.state;
  const { client, scope, currentScope } = input.commandScope, resolveRun = input.catalog.harness?.resolveRun;
  return useCallback((destination: RunDestination, { controller, opened, refused, current, cancel }: OpenIntent): void => {
    const { day, rows, canOpenRegisteredWorkflow } = context.current;
    const row = (destination.kind === "run" || destination.kind === "failure") && destination.day === day
      ? rows.find(item => item.runId === destination.runId) : undefined;
    if (row !== undefined && !canOpenRegisteredWorkflow(row.workflowId, row)) {
      refused(workflowUnavailableText());
      return;
    }
    const origin = routeRef.current;
    const owns = () => current() && currentScope.current === scope;
    const active = () => {
      if (owns()) return true;
      cancel();
      return false;
    };
    const resolve = async () => {
      if (resolveRun !== undefined) return resolveRun(destination, origin, { client, ...context.current });
      const stop = watchNavigation(controller, owns, subscribeQueueRows);
      try {
        const reads = notificationRunReads(client, controller, owns);
        return await resolveRunNavigation(reads, destination, origin, (id, run) => context.current.canOpenRegisteredWorkflow(id, run));
      } finally {
        stop();
      }
    };
    openResolvedRun({
      resolve,
      current: active,
      open: result => {
        if (result.state === "refused") {
          refused(result.message);
          return false;
        }
        setLaunchOpen(false);
        onFilter(["all"]);
        pendingRunFocus.current = result.route;
        setRoute({ ...result.route, view: { ...result.route.view, queueFilter: ["all"] } });
        opened();
        return true;
      },
      leaveSettings: (proceed, _cancel, current, prepare) => leaveSettings(proceed, cancel, current, prepare),
      settingsOpen: origin.settings !== undefined,
    });
  }, [client, scope, currentScope, subscribeQueueRows, context, resolveRun, leaveSettings, pendingRunFocus, routeRef, setRoute, setLaunchOpen, onFilter]);
}

function cancelOpening(controller: AbortController, ignored?: () => void) {
  controller.abort();
  ignored?.();
}

export function useNotificationOpening(input: NotificationInput, review: ReturnType<typeof useBulkResults>["review"]) {
  const { commands: { commandResults, consumeResult }, navigation: { leaveSettings, popstateRevision }, routeRef, setRoute } = input;
  const context = useNavigationContext(input);
  const openRun = useRunDestination(input, context);
  const pending = useRef<AbortController | undefined>(undefined);
  return useCallback((requested: NotificationDestination, opened: Opened, refused: Refused, attempt?: Pick<NoticeNavigation, "current" | "ignored" | "controller">): void => {
    pending.current?.abort();
    const controller = attempt?.controller ?? new AbortController(), origin = routeRef.current, historyRevision = popstateRevision.current;
    pending.current = controller;
    const cancel = () => cancelOpening(controller, attempt?.ignored);
    const current = () => (attempt === undefined || attempt.current()) && !controller.signal.aborted && routeRef.current === origin
      && popstateRevision.current === historyRevision;
    const destination = commandResultRun(requested);
    if (destination === undefined) { refused(notificationTargetUnavailable()); return; }
    switch (destination.kind) {
      case "local-command-result": {
        const entry = commandResults.find(result => result.id === destination.id);
        if (entry === undefined) { opened(); return; }
        openRun({ kind: "run", runId: RunIdSchema.parse(entry.targetRunId), day: entry.partitionDay }, { controller, current, refused, cancel, opened: () => {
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
        leaveSettings(() => {
          if (!current()) return;
          setRoute({ ...routeWithoutTakeovers(routeRef.current), settings: destination.section, settingsTarget: destination.target });
          opened();
        }, cancel, current);
        return;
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
      default: openRun(destination, { controller, opened, refused, current, cancel });
    }
  }, [openRun, context, commandResults, consumeResult, review, leaveSettings, routeRef, setRoute, popstateRevision]);
}
