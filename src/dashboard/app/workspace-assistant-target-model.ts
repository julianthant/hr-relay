import { useCallback, useRef, type RefObject } from "react";
import type { AssistantDataTarget } from "../../models/dashboard/assistant.js";
import { routeWithoutTakeovers, type AppRouteState } from "./navigation/url-state.js";
import type { RouteSetter } from "./navigation/view-route-model.js";
import type { WorkspaceScope } from "./workspace-command-scope-model.js";
import type { ShowToast } from "./workspace-input.js";
import type { WorkspaceNavigation } from "./workspace-navigation-model.js";

type PageTarget = Exclude<AssistantDataTarget, { kind: "run" | "person" }>;
type AssistantTargetInput = Readonly<{ commandScope: WorkspaceScope; navigation: WorkspaceNavigation; activeWorkflowId: string; today: string;
  routeRef: RefObject<AppRouteState>; setRoute: RouteSetter; toast: ShowToast }>;

function routeForPage(current: AppRouteState, target: PageTarget, activeWorkflowId: string): AppRouteState {
  const next = { ...routeWithoutTakeovers(current), start: false };
  if (target.kind === "queue") {
    if (target.filter === undefined) return { ...next, view: { ...next.view, search: true, searchQuery: target.query.q } };
    return { ...next, run: undefined, section: undefined, view: { ...next.view, queueMember: undefined, queueFilter: [target.filter], search: false } };
  }
  if (target.kind === "day") return { ...next, day: target.day, run: undefined, section: undefined, view: { ...next.view, queueMember: undefined, search: false } };
  if (target.kind === "workbook" || target.page === "spreadsheets") return { ...next, settings: "spreadsheets",
    view: { ...next.view, spreadsheet: target.kind === "workbook" ? target.libraryId : null, search: false } };
  if (target.page !== "analytics") return { ...next, explore: activeWorkflowId };
  return { ...next, activity: "", view: { ...next.view, activityPeriods: undefined, activityOrigin: undefined, activityBrowse: undefined } };
}

export function useAssistantTargetOpening({ commandScope, navigation, activeWorkflowId, today, routeRef, setRoute, toast }: AssistantTargetInput) {
  const { client, scope, currentScope } = commandScope, { leaveSettings, openRunAt } = navigation;
  const requests = useRef(0);
  const openPerson = useCallback((runId: string): void => {
    const request = requests.current, origin = routeRef.current;
    const current = () => request === requests.current && routeRef.current === origin && currentScope.current === scope;
    const unavailable = () => { if (current()) toast({ tone: "danger", title: "Could not open this run" }); };
    void client.searchRuns({ q: runId, scope: "run" }).then(page => {
      if (!current()) return;
      const hit = page.results.find(result => result.runId === runId);
      if (hit === undefined) unavailable();
      else openRunAt(runId, hit.partitionDay);
    }, unavailable);
  }, [client, scope, currentScope, openRunAt, routeRef, toast]);
  return useCallback((target: AssistantDataTarget): void => {
    requests.current += 1;
    if (target.kind === "run") {
      openRunAt(target.runId, target.day, target.section);
      return;
    }
    if (target.kind === "person") {
      openPerson(target.identityRef.runId);
      return;
    }
    if (target.kind === "day" && target.day > today) {
      toast({ tone: "danger", title: "Choose a day through today" });
      return;
    }
    leaveSettings(() => setRoute(current => routeForPage(current, target, activeWorkflowId)));
  }, [activeWorkflowId, openPerson, openRunAt, leaveSettings, setRoute, toast, today]);
}
