import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { compareNotificationRows } from "../../../runs/projections/notification-list.js";
import { NotificationWireSchema, upsertListedRow, type NotificationWire } from "../../../../models/dashboard/notification-wire.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import type { composeShell } from "./shell.js";

type StreamInput = {
  lane: boolean;
  readLaneList: () => Promise<NotificationWire[]>;
  snapshot: (actor: string) => NotificationWire[];
  current: (rows: readonly NotificationWire[]) => boolean;
  reportListReadFailure: (() => void) | undefined;
};
type NotificationListSource = NonNullable<Parameters<typeof composeShell>[0]["notificationList"]>;

function streamState(input: StreamInput) {
  let streamed: readonly NotificationWire[] | undefined;
  let pollFailure: Error | undefined;
  let pollPending: Promise<void> | undefined;
  const listListeners = new Set<() => void>();
  const notify = () => { for (const listener of listListeners) listener(); };
  const settlePoll = (rows: NotificationWire[]) => {
    const changed = pollFailure !== undefined || !isDeepStrictEqual(rows, streamed);
    pollFailure = undefined;
    streamed = rows;
    if (changed) notify();
  };
  const reportPollFailure = (error: unknown) => {
    if (!(error instanceof Error)) throw error;
    if (pollFailure === undefined) {
      pollFailure = error;
      input.reportListReadFailure?.();
    }
    notify();
  };
  const pollList = () => {
    if (streamed === undefined || listListeners.size === 0) return;
    if (input.lane) {
      if (pollPending !== undefined) return pollPending;
      const before = streamed;
      pollPending = input.readLaneList().then(rows => {
        if (streamed === before) settlePoll(rows);
      }, (error: unknown) => {
        if (streamed === before) reportPollFailure(error);
      }).finally(() => { pollPending = undefined; });
      return pollPending;
    }
    let rows: NotificationWire[];
    try {
      if (pollFailure === undefined && input.current(streamed)) return;
      rows = input.snapshot(LOCAL_OPERATOR_ACTOR_ID);
    } catch (error) {
      reportPollFailure(error);
      return;
    }
    settlePoll(rows);
  };
  return { pollList, listListeners, seed: (rows: NotificationWire[]) => { streamed ??= rows; return rows; },
    publish: (row: NotificationWire) => {
      if (streamed !== undefined) streamed = [...upsertListedRow(streamed, row)].sort(compareNotificationRows);
    } };
}

export function notificationStream(input: StreamInput): { streamList: NotificationListSource; pollList: () => Promise<void> | void } {
  const { pollList, listListeners, seed, publish } = streamState(input);
  return { pollList, streamList: {
    read: input.lane ? async () => seed(await input.readLaneList()) : () => seed(input.snapshot(LOCAL_OPERATOR_ACTOR_ID)),
    notePublication: publish,
    onChange: listener => { listListeners.add(listener); return () => { listListeners.delete(listener); }; },
  } };
}

export function laneList(laneRead: () => Promise<string>) {
  let decoded: { body: string; rows: NotificationWire[] } | undefined;
  return async () => {
    const body = await laneRead();
    if (decoded?.body === body) return decoded.rows;
    const rows = z.array(NotificationWireSchema).parse(JSON.parse(body));
    decoded = { body, rows };
    return rows;
  };
}
