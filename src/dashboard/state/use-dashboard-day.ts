import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NotificationArrival } from "../../models/dashboard/subscription.js";
import type { DashboardDayWire } from "../../models/dashboard/projection.js";
import type { MonthCountsState } from "../client/subscriptions/month-counts.js";
import { createRowStore, type RowStore, type SubscriptionState } from "../client/index.js";
import { protocolError } from "../client/errors.js";
import { createKeptResults, dropKeptResults, failed, loaded, loadingWith, type AsyncResource, type KeptResult } from "./async-resource.js";
import { useDashboardClient } from "./client-context-model.js";
import { noteRunData } from "./run-data-changes.js";

export type QueueRowSignal = "row" | "retired";

export interface DashboardDayState {
  readonly request: object;
  readonly stream?: object;
  readonly day: AsyncResource<DashboardDayWire>;
  readonly monthCountsState?: MonthCountsState;
  readonly connection: SubscriptionState;
  readonly rows: RowStore;
  readonly subscribePublications: (listener: (arrival: NotificationArrival) => void) => () => void;
  readonly queueRowRevision: (runId: string) => number | undefined;
  readonly subscribeQueueRows: (listener: (signal: QueueRowSignal) => void) => () => void;
  readonly refresh: () => void;
}

function dayForConnection(
  value: DashboardDayState, connection: SubscriptionState, shown: KeptResult<DashboardDayWire> | undefined,
): Pick<DashboardDayState, "day" | "monthCountsState"> {
  if (connection.state === "stopped" && connection.error !== undefined) return { day: failed(connection.error) };
  if (connection.state === "connecting") return { day: loadingWith(shown) };
  return { day: value.day, monthCountsState: value.monthCountsState };
}

function createQueueRowRevisions() {
  let latest: DashboardDayWire | undefined, retired = false, holders = 0;
  const listeners = new Set<(signal: QueueRowSignal) => void>();
  const publish = (frame: DashboardDayWire | undefined, signal: QueueRowSignal): void => { latest = frame; for (const listener of [...listeners]) listener(signal); };
  const retire = (): void => {
    if (holders > 0 || retired) return;
    retired = true; publish(undefined, "retired"); listeners.clear();
  };
  return {
    hold: (): void => { holders++; },
    release: (): void => { holders--; queueMicrotask(retire); },
    deliver: (frame: DashboardDayWire): void => publish(frame, "row"),
    invalidate: (): void => publish(undefined, "row"),
    read: {
      queueRowRevision: (runId: string): number | undefined => latest?.queueSurfaces.find(surface => surface.runId === runId)?.rowRevision,
      subscribeQueueRows: (listener: (signal: QueueRowSignal) => void) => {
        if (retired) { listener("retired"); return () => undefined; }
        listeners.add(listener); return () => { listeners.delete(listener); };
      },
    },
  };
}

export const KEPT_DAYS_LIMIT = 8;
const keptDays = createKeptResults<DashboardDayWire>(KEPT_DAYS_LIMIT);

export function keptDayFrame(client: object, authorityEpoch: object | undefined, actorId: string | undefined, day: string): DashboardDayWire | undefined {
  return keptDays.get(client, [authorityEpoch, actorId], day)?.value;
}

export function useDashboardDay(day: string | undefined, authorityEpoch?: object, actorId?: string, run?: string): DashboardDayState {
  const client = useDashboardClient();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const request = useMemo(() => {
    const listeners = new Set<(arrival: NotificationArrival) => void>();
    const kept = day === undefined ? undefined : keptDays.get(client, [authorityEpoch, actorId], day);
    return { rows: createRowStore(), queueRows: createQueueRowRevisions(), client, day, revision, authorityEpoch, actorId, kept,
      subscribePublications: (listener: (arrival: NotificationArrival) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      publishPublication: (arrival: NotificationArrival) => { for (const listener of listeners) listener(arrival); },
    };
  }, [client, day, revision, authorityEpoch, actorId]);
  const activeRequest = useRef(request);
  activeRequest.current = request;
  const subscribePublications = request.subscribePublications;
  const rows = request.rows, queueRows = request.queueRows;
  const selectedRun = useRef(run);
  selectedRun.current = run;
  const subscriptionRef = useRef<{ select: (run: string | undefined) => void } | undefined>(undefined);
  const [result, setResult] = useState<{ request: typeof request; value: DashboardDayState }>();
  useEffect(() => {
    let active = true;
    queueRows.hold();
    let shown = request.kept, stream = {};
    let value: DashboardDayState = { request, stream, day: loadingWith(shown), connection: { state: "connecting" }, rows, refresh, subscribePublications, ...queueRows.read };
    let opened = false;
    const owns = (): boolean => active && activeRequest.current === request;
    const publish = (): void => { if (active) setResult({ request, value }); };
    publish();
    if (day === undefined) return () => { active = false; queueRows.release(); };
    let subscription: { close: () => void } | undefined;
    queueMicrotask(() => { if (!active) return; subscription = subscriptionRef.current = client.subscribeDay({
      day, rows, ...(selectedRun.current === undefined ? {} : { run: selectedRun.current }),
      ...(actorId === undefined ? {} : { publications: { actorId, onPublication: (arrival: NotificationArrival) => {
        if (!active || activeRequest.current !== request) return;
        request.publishPublication(arrival);
      } } }),
      onDay: (next, cursor = next.snapshotCursor, monthCounts = "ready") => {
        if (!active) return;
        if (next.day !== day) {
          const error = protocolError("day-request-identity-mismatch");
          value = { request, stream, day: failed(error), connection: { state: "stopped", error }, rows, refresh, subscribePublications, ...queueRows.read }; queueRows.invalidate();
        } else {
          opened = true;
          if (owns()) {
            const previous = keptDayFrame(client, authorityEpoch, actorId, day);
            keptDays.keep(client, [authorityEpoch, actorId], day, { value: next, at: cursor });
            noteRunData(client, next, previous, monthCounts);
          }
          value = { ...value, day: loaded(next), monthCountsState: monthCounts };
          if (owns()) queueRows.deliver(next);
        }
        publish();
      },
      onState: (connection) => {
        if (!active) return;
        if (connection.state === "connecting" && opened) {
          opened = false;
          shown = undefined;
          stream = {};
          queueRows.invalidate(); if (owns()) dropKeptResults(client);
        }
        if (connection.state !== "connecting" && connection.state !== "stopped") opened = true; else if (connection.state === "stopped" && connection.error !== undefined) queueRows.invalidate();
        const next = dayForConnection(value, connection, shown);
        value = { request, stream, ...next, connection, rows, refresh, subscribePublications, ...queueRows.read };
        publish();
      },
    }); });
    return () => { active = false; subscription?.close(); subscriptionRef.current = undefined; queueRows.release(); };
  }, [client, day, actorId, authorityEpoch, request, refresh, subscribePublications, rows, queueRows]);
  useEffect(() => { subscriptionRef.current?.select(run); }, [run]);
  const current = result?.request === request ? result.value : { request, day: loadingWith(request.kept), connection: { state: "connecting" as const }, rows, refresh, subscribePublications, ...queueRows.read };
  return current;
}
