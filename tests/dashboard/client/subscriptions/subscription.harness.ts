import assert from "node:assert/strict";
import { subscribeDashboardDay, type SubscriptionState } from "../../../../src/dashboard/client/subscriptions/subscription.js";
import type { DashboardTransport, SseMessage, StreamHandle } from "../../../../src/dashboard/client/transport.js";
import { type DashboardDayWire } from "../../../../src/models/dashboard/projection.js";
import { type NotificationArrival } from "../../../../src/models/dashboard/subscription.js";
import { createClientDayFixtures } from "../../../support/helpers/dashboard/client-day-fixtures.js";

export const DAY = "2026-08-03";
export const HASH_D = "d".repeat(64);
const RUN_ID = "3b8f0a1e-2c4d-4e6f-8a9b-0c1d2e3f4a5b";

const { surfaceOf: surfaceInput, dayOf: dayInput } = createClientDayFixtures(DAY, HASH_D);

export function surfaceOf(rowRevision: number): Record<string, unknown> {
  return surfaceInput(RUN_ID, rowRevision, "EID 10873698", "queued");
}

export function dayOf(surfaces: readonly Record<string, unknown>[], cursor: string): DashboardDayWire {
  return dayInput(surfaces, cursor);
}

export function hello(cursor: string, projectionGeneration = 7): Record<string, unknown> {
  return { type: "hello", wireVersion: 1, descriptorHash: HASH_D, projectionGeneration, cursor };
}

export function snapshotEnvelope(cursor: string, surfaces: readonly Record<string, unknown>[], projectionGeneration = 7): Record<string, unknown> {
  return { type: "snapshot", topic: "dashboard-day", rows: [], position: 0, cursor, payload: { ...dayOf(surfaces, cursor), projectionGeneration } };
}

function cursorBefore(cursor: string): string {
  return `pc:${String(Math.max(1, Number(cursor.slice(3)) - 1))}`;
}

export function replacePatch(cursor: string, rowRevision: number): Record<string, unknown> {
  return {
    type: "change",
    rows: [],
    topic: "dashboard-day",
    cursor,
    after: cursorBefore(cursor),
    position: 0,
    day: {
      operation: "replace-queue-surface",
      target: { runId: RUN_ID, rowRevision },
      replacement: surfaceOf(rowRevision),
    },
  };
}

export function removePatch(cursor: string, rowRevision: number): Record<string, unknown> {
  return {
    type: "change",
    rows: [],
    topic: "dashboard-day",
    cursor,
    after: cursorBefore(cursor),
    position: 0,
    day: {
      operation: "remove-queue-surface",
      target: { runId: RUN_ID, rowRevision },
      reason: "the run was deleted from the queue",
    },
  };
}

interface FakeStream {
  readonly lastEventId: string | undefined;
  readonly lastProjectionGeneration: number | undefined;
  push(envelope: Record<string, unknown>): void;
  eof(): void;
  fail(reason: unknown): void;
}

export interface Harness {
  readonly streams: FakeStream[];
  readonly days: DashboardDayWire[];
  readonly cursors: (string | undefined)[];
  readonly states: SubscriptionState[];
  readonly scheduled: number[];
  runScheduled(): void;
  close(): void;
}

function fakeTransport(streams: FakeStream[]): DashboardTransport {
  const served = {
    openStream(
      path: string,
      options: Readonly<{
        lastEventId?: string;
        lastProjectionGeneration?: number;
        onMessage: (message: SseMessage) => void;
      }>,
    ): StreamHandle {
      void path;
      let settle: () => void = () => undefined;
      let reject: (reason: unknown) => void = () => undefined;
      const done = new Promise<void>((resolveDone, rejectDone) => {
        settle = resolveDone;
        reject = rejectDone;
      });
      streams.push({
        lastEventId: options.lastEventId,
        lastProjectionGeneration: options.lastProjectionGeneration,
        push: (envelope) => {
          options.onMessage({ data: JSON.stringify(envelope) });
        },
        eof: () => settle(),
        fail: (reason) => reject(reason),
      });
      return Object.freeze({ done, close: (): void => settle() });
    },
  } as unknown as DashboardTransport;

  return new Proxy(served, {
    get(target, property, receiver) {
      if (!(property in target)) {
        throw new Error(`the subscription fixture does not serve DashboardTransport.${String(property)}`);
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
}

export function subscribe(onPublication?: (arrival: NotificationArrival) => void): Harness {
  const streams: FakeStream[] = [];
  const days: DashboardDayWire[] = [];
  const cursors: (string | undefined)[] = [];
  const states: SubscriptionState[] = [];
  const scheduled: number[] = [];
  let pending: (() => void) | undefined;

  const subscription = subscribeDashboardDay({
    transport: fakeTransport(streams),
    day: DAY,
    ...(onPublication === undefined ? {} : { publications: { actorId: "local-operator", onPublication } }),
    onDay: (day, cursor) => { days.push(day); cursors.push(cursor); },
    onState: (state) => states.push(state),
    schedule: (delayMs, run) => {
      scheduled.push(delayMs);
      pending = run;
      return () => {
        pending = undefined;
      };
    },
  });

  return {
    streams,
    days,
    cursors,
    states,
    scheduled,
    runScheduled: () => {
      const next = pending;
      if (next === undefined) throw new Error("no reconnect was scheduled");
      pending = undefined;
      next();
    },
    close: () => subscription.close(),
  };
}

export async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

export function liveAtCursorTwo(): Harness {
  const h = subscribe();
  h.streams[0].push(hello("pc:1"));
  h.streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(1)]));
  h.streams[0].push(replacePatch("pc:2", 2));
  assert.equal(h.days.length, 2);
  assert.equal(h.days[1].queueSurfaces[0].rowRevision, 2);
  return h;
}
