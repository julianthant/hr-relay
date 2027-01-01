import { useEffect, useState } from "react";
import { parseRoute, routeAdvancesHistory, routeToSearch, type AppRouteState } from "./url-state.js";
import { routeWithoutLaunch, routeWithWorkflow, type RouteSetter } from "./view-route-model.js";

export interface RouteHistoryTarget {
  readonly route: AppRouteState;
  readonly cursor: number;
  readonly intent?: number;
}

export type PopstateRouteHandler = (target: RouteHistoryTarget) => void;

export interface NativeRouteHistory {
  accept(target: RouteHistoryTarget): void;
  restore(target: RouteHistoryTarget, afterRestore: () => void): void;
  replay(target: RouteHistoryTarget): void;
  showWorkflow(workflow: string | undefined): void;
}

interface RouteWrite { readonly route: AppRouteState; readonly mode: "push" | "replace"; readonly leaving: string | undefined }
type PendingTraversal =
  | { readonly cursor: number; readonly kind: "restore"; readonly afterRestore: () => void }
  | { readonly cursor: number; readonly kind: "accept"; readonly route: AppRouteState };

const ROUTE_CURSOR_KEY = "hrDashboardRouteCursor";
const LAUNCH_ERA_KEY = "hrDashboardLaunchEra";
const LAUNCH_OWNER_KEY = "hrDashboardLaunchOwner";
const entryValue = (state: unknown, key: string): unknown => typeof state === "object" && state !== null ? Reflect.get(state, key) : undefined;

function entryCount(state: unknown, key: string): number | undefined {
  const count = entryValue(state, key);
  return typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : undefined;
}

const cursorOf = (state: unknown): number | undefined => entryCount(state, ROUTE_CURSOR_KEY);
const launchEraOf = (state: unknown): number => entryCount(state, LAUNCH_ERA_KEY) ?? 0;

function launchOwnerOf(state: unknown): string | undefined {
  const owner = entryValue(state, LAUNCH_OWNER_KEY);
  return typeof owner === "string" ? owner : undefined;
}

class RouteHistory {
  private accepted: AppRouteState;
  private readonly show: (route: AppRouteState) => void;
  private cursor = cursorOf(window.history.state) ?? 0;
  private launchEra = launchEraOf(window.history.state);
  private launchOwner = launchOwnerOf(window.history.state);
  private intent = 0;
  private workflow: string | undefined;
  private pendingWrite: RouteWrite | undefined;
  private queuedWrite: RouteWrite | undefined;
  private traversal: PendingTraversal | undefined;

  constructor(route: AppRouteState, show: (route: AppRouteState) => void) {
    this.accepted = route;
    this.show = show;
  }

  readonly setRoute: RouteSetter = (next, mode = "push") => {
    const unwritten = this.pendingWrite ?? this.queuedWrite;
    const route = typeof next === "function" ? next(unwritten?.route ?? this.accepted) : next;
    const leaving = unwritten === undefined ? this.workflow : unwritten.leaving;
    this.intent += 1;
    if (this.traversal !== undefined) {
      this.queuedWrite = { route, mode, leaving };
      return;
    }
    const scheduled = this.pendingWrite !== undefined;
    this.pendingWrite = { route, mode: this.pendingWrite?.mode === "push" ? "push" : mode, leaving };
    if (!scheduled) queueMicrotask(() => {
      const write = this.pendingWrite;
      this.pendingWrite = undefined;
      if (write) this.writeHistory(write);
    });
  };

  readonly native: NativeRouteHistory = {
    accept: target => {
      this.traversal = undefined;
      this.settle(target);
    },
    restore: (target, afterRestore) => {
      const delta = this.cursor - target.cursor;
      if (delta === 0) { afterRestore(); return; }
      this.traverse(delta, { cursor: this.cursor, kind: "restore", afterRestore });
    },
    replay: target => {
      if (target.intent !== undefined && target.intent !== this.intent) return;
      const delta = target.cursor - this.cursor;
      if (delta === 0) {
        this.settle(target);
        return;
      }
      this.traverse(delta, { cursor: target.cursor, kind: "accept", route: target.route });
    },
    showWorkflow: workflow => { this.workflow = workflow; },
  };

  readonly claimLaunch = (owner: string): void => {
    const prior = this.launchOwner;
    if (prior === owner) return;
    this.launchOwner = owner;
    if (prior === undefined) {
      window.history.replaceState(this.entry(cursorOf(window.history.state) ?? this.cursor), "", window.location.href);
      return;
    }
    this.launchEra += 1;
    this.setRoute(routeWithoutLaunch, "replace");
  };

  private entry(cursor: number): Record<string, number | string> {
    return { [ROUTE_CURSOR_KEY]: cursor, ...(this.launchEra === 0 ? {} : { [LAUNCH_ERA_KEY]: this.launchEra }),
      ...(this.launchOwner === undefined ? {} : { [LAUNCH_OWNER_KEY]: this.launchOwner }) };
  }

  private poppedRoute(cursor: number): AppRouteState {
    const route = parseRoute(window.location.search);
    const owner = launchOwnerOf(window.history.state), sameEra = launchEraOf(window.history.state) === this.launchEra;
    if (sameEra && owner === this.launchOwner) return route;
    if (sameEra && owner === undefined) {
      window.history.replaceState(this.entry(cursor), "", window.location.href);
      return route;
    }
    const kept = routeWithoutLaunch(route);
    window.history.replaceState(this.entry(cursor), "", `${window.location.pathname}${routeToSearch(kept)}`);
    return kept;
  }

  markEntry(): void {
    if (cursorOf(window.history.state) === undefined) {
      window.history.replaceState(this.entry(this.cursor), "", window.location.href);
    }
  }

  popped(handler: PopstateRouteHandler | undefined): void {
    const cursor = cursorOf(window.history.state);
    if (cursor === undefined) throw new Error("dashboard history entry has no route cursor");
    const route = this.poppedRoute(cursor);
    const { traversal } = this;
    if (traversal?.cursor === cursor) {
      this.finish(traversal, { route, cursor });
      return;
    }
    if (traversal === undefined && cursor === this.cursor && routeToSearch(route) === routeToSearch(this.accepted)) return;
    const target = { route, cursor, intent: ++this.intent };
    if (handler === undefined) this.settle(target);
    else handler(target);
  }

  private finish(traversal: PendingTraversal, target: RouteHistoryTarget): void {
    this.traversal = undefined;
    this.cursor = target.cursor;
    const queued = this.queuedWrite;
    this.queuedWrite = undefined;
    if (queued !== undefined) this.writeHistory(queued);
    else if (traversal.kind === "restore") traversal.afterRestore();
    else this.settle(target);
  }

  private traverse(delta: number, traversal: PendingTraversal): void {
    this.traversal = traversal;
    window.history.go(delta);
  }

  private settle({ route, cursor }: RouteHistoryTarget): void {
    this.cursor = cursor;
    this.accepted = route;
    this.show(route);
  }

  private writeHistory({ route: next, mode, leaving }: RouteWrite): void {
    const leaves = mode === "push" && routeAdvancesHistory(next, window.location.search);
    const entry = parseRoute(window.location.search), named = leaves ? routeWithWorkflow(entry, leaving) : entry;
    if (named !== entry) window.history.replaceState(window.history.state, "", `${window.location.pathname}${routeToSearch(named)}`);
    const route = leaves ? routeWithWorkflow(next, leaving) : next;
    const advances = routeAdvancesHistory(route, window.location.search);
    if (advances || launchEraOf(window.history.state) !== this.launchEra) {
      const push = advances && mode === "push";
      if (push) this.cursor += 1;
      window.history[push ? "pushState" : "replaceState"](this.entry(this.cursor), "", `${window.location.pathname}${routeToSearch(route)}`);
    }
    this.accepted = route;
    this.show(route);
  }
}

export function useRoute(
  onPopstateRef: { readonly current: PopstateRouteHandler | undefined },
): [AppRouteState, RouteSetter, NativeRouteHistory, (owner: string) => void] {
  const [route, showRoute] = useState<AppRouteState>(() => parseRoute(window.location.search));
  const [history] = useState(() => new RouteHistory(route, showRoute));
  useEffect(() => { history.markEntry(); }, [history]);
  useEffect(() => {
    const onPop = (): void => history.popped(onPopstateRef.current);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [history, onPopstateRef]);
  return [route, history.setRoute, history.native, history.claimLaunch];
}
