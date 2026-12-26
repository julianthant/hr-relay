import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { listedAhead, upsertListedRow, type NotificationWire } from "../../models/dashboard/notification-wire.js";
import type { NotificationArrival } from "../../models/dashboard/subscription.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";
import type { HeldNotificationStatus } from "../client/subscriptions/row-store.js";
import type { NotificationItem, NotificationsState } from "../surfaces/notifications/notifications-view-model.js";
import { clearAllNotices, clearNotice, type ClearedRows, type InboxLive, type InboxRequest, type InboxSession } from "./inbox-commands.js";
import { openNotice, readAllNotices, type NoticeNavigation } from "./inbox-control.js";
import { NO_MODES, foldRows, inboxMessage, inboxProjection, notificationItem, notificationTargetMatches, shownRows } from "./inbox-rows.js";
import type { RunModes } from "./notice-events.js";

export { foldRows, inboxMessage, inboxProjection, notificationPolicy, notificationTargetMatches } from "./inbox-rows.js";

export type InboxArrival = Readonly<{ sourceId: string; item: NotificationItem }>;

export interface InboxWiring {
  readonly state: NotificationsState;
  readonly notice: string;
  canAct(id: string): boolean;
  canClear(id: string): boolean;
  readAll(): Promise<void>;
  clear(...ids: readonly string[]): Promise<boolean>;
  clearAll(show: "all" | "unread"): Promise<void>;
  onPublication(listener: (arrival: InboxArrival) => void): () => void;
  open(item: NotificationItem, navigation: NoticeNavigation): void;
}

const NO_UPSERTS: readonly NotificationWire[] = Object.freeze([]);
const noStatus = (): HeldNotificationStatus | undefined => undefined;
const noList = () => undefined;

function useRequestState<Value>(request: InboxRequest) {
  const [held, setHeld] = useState<{ request: InboxRequest; value: Value }>();
  const update = useCallback((next: (previous: Value | undefined) => Value) => {
    setHeld(previous => ({ request, value: next(previous?.request === request ? previous.value : undefined) }));
  }, [request]);
  return [held?.request === request ? held.value : undefined, update] as const;
}

function useInboxRows({ rows: store }: DashboardCommandBinding["authority"]["dayState"], request: InboxRequest) {
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const status = useSyncExternalStore(subscribe, () => store.notificationStatus(), noStatus);
  const list = useSyncExternalStore(subscribe, () => store.notificationList(request.scope.actorId), noList);
  const baseRows = list?.rows;
  const baseRef = useRef(baseRows);
  baseRef.current = baseRows;
  const [held = NO_UPSERTS, updateHeld] = useRequestState<readonly NotificationWire[]>(request);
  const rows = useMemo(() => baseRows === undefined ? undefined
    : held.filter(row => listedAhead(baseRows, row, true)).reduce(upsertListedRow, baseRows), [baseRows, held]);
  const overlay = useCallback((changed: readonly NotificationWire[]): void => {
    const base = baseRef.current;
    updateHeld(previous => changed.reduce(upsertListedRow, (previous ?? NO_UPSERTS).filter(held => base !== undefined && listedAhead(base, held, true))));
  }, [updateHeld]);
  return { status, list, rows, overlay };
}

type InboxRows = ReturnType<typeof useInboxRows>;

function inboxUsable({ list, rows, status }: InboxRows, enabled: boolean): boolean {
  return enabled && rows !== undefined && list?.unavailable === false && status !== undefined && !status.unavailable;
}

function inboxCurrent({ list, status }: InboxRows, { day, connection }: DashboardCommandBinding["authority"]["dayState"]): boolean {
  return list?.stale !== true && status?.stale !== true && day.state === "loaded" && connection.state === "live";
}

function statusNotice({ list, status }: InboxRows): string {
  const observation = status?.status;
  if (list?.unavailable === true || status?.unavailable === true) return inboxMessage("DASHBOARD_READ_FAILED");
  if (observation === undefined || observation.state === "ready") return "";
  return observation.code === "NOTIFICATION_RECEIPT_MISSING" ? "Some earlier notifications could not be loaded."
    : inboxMessage(observation.code ?? "NOTIFICATION_OBSERVATION_FAILED");
}

function inboxNotice(served: InboxRows, enabled: boolean, notices: readonly (string | undefined)[]): string {
  const pending = enabled && served.rows !== undefined && served.status === undefined ? inboxMessage("NOTIFICATION_REFRESH_PENDING") : "";
  const covered = served.rows === undefined && served.list?.unavailable === true;
  return [pending, enabled && !covered ? statusNotice(served) : "", ...notices].filter(Boolean).join(" ");
}

function useInboxState({ list, rows }: InboxRows, { authority: { now, dayState } }: DashboardCommandBinding, { groups, modes }: InboxGroups, gone?: ReadonlySet<string>): NotificationsState {
  const loaded = rows !== undefined, failed = dayState.day.state === "failed" || list?.unavailable === true;
  return useMemo<NotificationsState>(() => {
    if (loaded) return inboxProjection(groups, now(), { gone, modes }).state;
    return failed ? { state: "unavailable", reason: inboxMessage("DASHBOARD_READ_FAILED") } : { state: "loading" };
  }, [loaded, failed, groups, modes, gone, now]);
}

type DayView = DashboardCommandBinding["authority"]["dayState"]["day"];

function useRunModes(day: DayView): RunModes {
  const held = useRef<{ modes: RunModes; day?: Extract<DayView, { state: "loaded" }>["value"] }>({ modes: NO_MODES });
  if (day.state === "loaded" && held.current.day !== day.value) {
    const { modes } = held.current;
    let changed: Map<string, "dry-run" | "live"> | undefined;
    for (const run of day.value.queueSurfaces) {
      const mode = run.dryRun ? "dry-run" : "live";
      if ((changed ?? modes).get(run.runId) === mode) continue;
      changed ??= new Map(modes);
      changed.set(run.runId, mode);
    }
    held.current = { day: day.value, modes: changed ?? modes };
  }
  return held.current.modes;
}

function useInboxGroups(rows: readonly NotificationWire[] | undefined, cleared: ClearedRows | undefined, day: DayView) {
  const modes = useRunModes(day);
  return useMemo(() => ({ groups: foldRows(shownRows(rows ?? NO_UPSERTS, cleared), modes), modes }), [rows, cleared, modes]);
}

type InboxGroups = ReturnType<typeof useInboxGroups>;

function useArrivals(request: InboxRequest, live: InboxSession["live"], subscribePublications: DashboardCommandBinding["authority"]["dayState"]["subscribePublications"]) {
  const listeners = useRef(new Set<(arrival: InboxArrival) => void>());
  const [notice, updateNotice] = useRequestState<string>(request);
  useEffect(() => {
    if (!request.enabled) return;
    const delivered = new Set<string>();
    return subscribePublications(({ publication, target }: NotificationArrival) => {
      if (live.current.request !== request || publication.actorId !== request.scope.actorId || delivered.has(publication.sourceId)) return;
      delivered.add(publication.sourceId);
      const row = publication.notification;
      if (row.kind === "backfill-gap" || row.state === "snoozed") return;
      const arrival = { sourceId: publication.sourceId, item: notificationItem(row, live.current.binding.authority.now()) };
      for (const listener of listeners.current) listener(arrival);
      if (!notificationTargetMatches(row, target)) updateNotice(() => inboxMessage("NOTIFICATION_TARGET_UNAVAILABLE"));
    });
  }, [request, live, subscribePublications, updateNotice]);
  const onPublication = useCallback((listener: (arrival: InboxArrival) => void) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  }, []);
  return { notice, onPublication };
}

function useInboxActions(session: InboxSession, { state, notice, usable, clearsNow, onPublication }: Pick<InboxWiring, "state" | "notice" | "onPublication"> & Pick<InboxLive, "usable" | "clearsNow">): InboxWiring {
  return useMemo<InboxWiring>(() => ({
    state, notice, onPublication,
    canAct: () => usable,
    canClear: () => clearsNow,
    clear: (...ids) => clearNotice(session, ids),
    clearAll: show => clearAllNotices(session, show),
    readAll: () => readAllNotices(session),
    open: (item, navigation) => openNotice(session, item, navigation),
  }), [session, state, notice, usable, clearsNow, onPublication]);
}

export function useInboxWiring({ client, enabled, binding }: { client: DashboardClient; enabled: boolean; binding: DashboardCommandBinding }): InboxWiring {
  const { dayState } = binding.authority, { scope } = binding;
  const stream = dayState.stream ?? dayState.request;
  const request = useMemo<InboxRequest>(() => ({ client, enabled, scope, stream }), [client, enabled, scope, stream]);
  const served = useInboxRows(dayState, request);
  const [commandNotice, updateCommandNotice] = useRequestState<string>(request);
  const [gone, updateGone] = useRequestState<ReadonlySet<string>>(request);
  const [cleared, updateCleared] = useRequestState<ClearedRows>(request);
  const grouped = useInboxGroups(served.rows, cleared, dayState.day);
  const usable = inboxUsable(served, enabled), clearsNow = usable && scope.readOnlyReason === undefined && inboxCurrent(served, dayState);
  const state: InboxLive = { request, binding, usable, clearsNow, rows: served.rows, cleared };
  const live = useRef(state);
  live.current = state;

  const arrivals = useArrivals(request, live, dayState.subscribePublications);
  const { overlay } = served;
  const session = useMemo<InboxSession>(() => ({ request, live, groups: grouped.groups, refresh: () => live.current.binding.authority.dayState.refresh(),
    notify: text => updateCommandNotice(() => text), overlay, setCleared: next => updateCleared(() => next),
    markGone: id => updateGone(previous => new Set([...(previous ?? []), id])) }), [request, grouped, overlay, updateCommandNotice, updateCleared, updateGone]);
  return useInboxActions(session, { state: useInboxState(served, binding, grouped, gone), usable, clearsNow,
    notice: inboxNotice(served, enabled, [commandNotice, arrivals.notice]), onPublication: arrivals.onPublication });
}
