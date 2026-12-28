import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NotificationArrival } from "../../models/dashboard/subscription.js";
import type { DashboardDayWire } from "../../models/dashboard/projection.js";
import type { MonthCountsState } from "../client/subscriptions/month-counts.js";
import { createRowStore, type DashboardClient, type RowStore, type RowStoreWriter, type SubscriptionState } from "../client/index.js";
import { protocolError } from "../client/errors.js";
import { createKeptResults, dropKeptResults, failed, loaded, loadingWith, type AsyncResource, type KeptResult } from "./async-resource.js";
import { useDashboardClient } from "./client-context-model.js";
import { expiredOpeningReads, noteRunData, type RunDataRevision } from "./run-data-changes.js";

export type QueueRowSignal = "row" | "retired";

export interface DashboardDayState {
  readonly request: object;
  readonly openingDay?: string;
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
): Pick<DashboardDayState, "openingDay" | "day" | "monthCountsState"> {
  if (connection.state === "stopped" && connection.error !== undefined) return { openingDay: undefined, day: failed(connection.error) };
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

const runMarks = new WeakMap<object, readonly [unconfirmed: Set<string>, refused: Set<string>]>();

function runMarksOf(client: object) {
  const marks = runMarks.get(client) ?? [new Set<string>(), new Set<string>()] as const;
  runMarks.set(client, marks);
  return marks;
}

interface DayRequest extends Pick<DashboardDayState, "subscribePublications"> {
  expiry?: WeakSet<RunDataRevision>;
  readonly rows: RowStoreWriter;
  readonly client: DashboardClient;
  readonly day: string | undefined;
  readonly revision: number;
  readonly authorityEpoch: object | undefined;
  readonly actorId: string | undefined;
  readonly kept: KeptResult<DashboardDayWire> | undefined;
  readonly queueRows: ReturnType<typeof createQueueRowRevisions>;
  readonly refresh: () => void;
  readonly publishPublication: (arrival: NotificationArrival) => void;
}

function createDayRequest(input: Pick<DayRequest, "client" | "day" | "revision" | "authorityEpoch" | "actorId" | "refresh">): DayRequest {
  const { client, day, authorityEpoch, actorId } = input;
  const listeners = new Set<(arrival: NotificationArrival) => void>();
  return { ...input, rows: createRowStore(...runMarksOf(client)), queueRows: createQueueRowRevisions(),
    kept: day === undefined ? undefined : keptDays.get(client, [authorityEpoch, actorId], day),
    subscribePublications: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    publishPublication: arrival => { for (const listener of listeners) listener(arrival); } };
}

function openingState(request: DayRequest): DashboardDayState {
  const { rows, refresh, subscribePublications, queueRows, kept } = request;
  return { request, openingDay: request.day, day: loadingWith(kept), connection: { state: "connecting" }, rows, refresh, subscribePublications, ...queueRows.read };
}

function keepDay(request: DayRequest, next: DashboardDayWire, at: string | number, monthCounts: MonthCountsState): void {
  const { client, authorityEpoch, actorId, expiry } = request;
  request.expiry = undefined;
  const previous = keptDayFrame(client, authorityEpoch, actorId, next.day) ?? expiry;
  keptDays.keep(client, [authorityEpoch, actorId], next.day, { value: next, at });
  noteRunData(client, next, previous, monthCounts);
}

function createDayStream(request: DayRequest, owns: () => boolean, show: (value: DashboardDayState) => void, onLive?: () => void) {
  const { client, day, queueRows } = request;
  let shown = request.kept, opened = false;
  let value: DashboardDayState = { ...openingState(request), stream: {} };
  const publish = (patch: Partial<DashboardDayState>): void => {
    value = { ...value, ...patch };
    show(value);
  };
  const reopen = (keep?: true): void => {
    queueRows.invalidate();
    if (keep) return;
    request.expiry = undefined;
    opened = false;
    shown = undefined;
    value = { ...value, stream: {} };
    if (owns()) dropKeptResults(client);
  };
  return {
    open: () => publish({}),
    onDay(next: DashboardDayWire, cursor: string | number = next.snapshotCursor, monthCounts: MonthCountsState = "ready"): void {
      if (next.day !== day) {
        const error = protocolError("day-request-identity-mismatch");
        queueRows.invalidate();
        publish({ openingDay: undefined, day: failed(error), monthCountsState: undefined, connection: { state: "stopped", error } });
        return;
      }
      opened = true;
      shown = { value: next, at: cursor };
      const owned = owns();
      if (owned) keepDay(request, next, cursor, monthCounts);
      value = { ...value, openingDay: undefined, day: loaded(next), monthCountsState: monthCounts };
      if (owned) queueRows.deliver(next);
      show(value);
    },
    onState(connection: SubscriptionState): void {
      if (connection.state === "live" && value.connection.state !== "live") onLive?.();
      if (connection.state === "connecting" && opened) reopen(connection.keep);
      if (connection.state !== "connecting" && connection.state !== "stopped") opened = true;
      else if (connection.state === "stopped" && connection.error !== undefined) {
        request.expiry = expiredOpeningReads.get(connection.error);
        queueRows.invalidate();
      }
      publish({ monthCountsState: undefined, ...dayForConnection(value, connection, shown), connection });
    },
  };
}

export function useDashboardDay(day: string | undefined, authorityEpoch?: object, actorId?: string, { run, onLive }: { run?: string | undefined; onLive?: () => void } = {}): DashboardDayState {
  const client = useDashboardClient();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const request = useMemo(() => createDayRequest({ client, day, revision, authorityEpoch, actorId, refresh }), [client, day, revision, authorityEpoch, actorId, refresh]);
  const activeRequest = useRef(request);
  activeRequest.current = request;
  const selectedRun = useRef(run);
  selectedRun.current = run;
  const subscriptionRef = useRef<{ select: (run: string | undefined) => void } | undefined>(undefined);
  const [result, setResult] = useState<{ request: DayRequest; value: DashboardDayState }>();
  useEffect(() => {
    const { queueRows, rows } = request;
    let active = true, subscription: { close: () => void } | undefined;
    const owns = (): boolean => active && activeRequest.current === request;
    queueRows.hold();
    const stream = createDayStream(request, owns, value => setResult({ request, value }), onLive);
    stream.open();
    if (day !== undefined) queueMicrotask(() => {
      if (!active) return;
      subscription = subscriptionRef.current = client.subscribeDay({
        day, rows, ...(selectedRun.current === undefined ? {} : { run: selectedRun.current }),
        ...(actorId === undefined ? {} : { publications: { actorId, onPublication: arrival => { if (owns()) request.publishPublication(arrival); } } }),
        onDay: (next, cursor, monthCounts) => { if (active) stream.onDay(next, cursor, monthCounts); },
        onState: connection => { if (active) stream.onState(connection); },
      });
    });
    return () => {
      active = false;
      subscription?.close();
      if (day !== undefined) subscriptionRef.current = undefined;
      queueRows.release();
    };

  }, [client, day, actorId, request, onLive]);
  useEffect(() => { subscriptionRef.current?.select(run); }, [run]);
  return result?.request === request ? result.value : openingState(request);
}
