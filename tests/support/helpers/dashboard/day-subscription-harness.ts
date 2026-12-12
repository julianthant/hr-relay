import assert from "node:assert/strict";
import { subscribeDashboardDay, type SubscriptionState } from "../../../../src/dashboard/client/subscriptions/subscription.js";
import type { DashboardTransport, SseMessage, StreamHandle } from "../../../../src/dashboard/client/transport.js";
import type { DashboardDayWire } from "../../../../src/models/dashboard/projection.js";
import type { NotificationArrival } from "../../../../src/models/dashboard/subscription.js";
import { createClientDayFixtures } from "./client-day-fixtures.js";

const DAY = "2026-08-03";
const HASH_D = "d".repeat(64);
const RUN_ID = "3b8f0a1e-2c4d-4e6f-8a9b-0c1d2e3f4a5b";
export const OTHER_RUN = "11111111-1111-4111-8111-111111111111";
const fixtures = createClientDayFixtures(DAY, HASH_D);

export function surfaceOf(rowRevision: number): Record<string, unknown> {
  return fixtures.surfaceOf(RUN_ID, rowRevision, "EID 10873698", "queued");
}

export function dayOf(surfaces: readonly Record<string, unknown>[], cursor: string): DashboardDayWire {
  return fixtures.dayOf(surfaces, cursor);
}

export function hello(cursor: string, projectionGeneration = 7): Record<string, unknown> {
  return { type: "hello", wireVersion: 1, descriptorHash: HASH_D, projectionGeneration, cursor };
}

export function snapshotEnvelope(cursor: string, surfaces: readonly Record<string, unknown>[], projectionGeneration = 7): Record<string, unknown> {
  const payload = { ...dayOf(surfaces, cursor), projectionGeneration };
  return { type: "snapshot", topic: "dashboard-day", rows: [], position: 0, cursor, payload };
}

function changeEnvelope(cursor: string, day: Record<string, unknown>): Record<string, unknown> {
  const after = `pc:${String(Math.max(1, Number(cursor.slice(3)) - 1))}`;
  return { type: "change", rows: [], topic: "dashboard-day", cursor, after, position: 0, day };
}

export function replacePatch(cursor: string, rowRevision: number): Record<string, unknown> {
  const target = { runId: RUN_ID, rowRevision };
  return changeEnvelope(cursor, { operation: "replace-queue-surface", target, replacement: surfaceOf(rowRevision) });
}

export function removePatch(cursor: string, runId: string): Record<string, unknown> {
  const target = { runId, rowRevision: 1 };
  return changeEnvelope(cursor, { operation: "remove-queue-surface", target, reason: "the run was deleted from the queue" });
}

export const PUBLISHED_ROW = {
  kind: "notification",
  notificationId: "00000000-0000-4000-8000-000000000111",
  actorId: "local-operator",
  channel: "ping",
  count: 1,
  publicationId: "b".repeat(64),
  trigger: "storage",
  readState: "unread",
  state: "unread",
  severity: "warning",
  title: "Storage health degraded",
  occurredAt: "2026-08-03T17:00:00Z",
  revision: 1,
  context: { state: "not-applicable" },
  sourceEvent: { state: "available", kind: "storage-degraded" },
};

export function publicationEnvelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "notification-publication",
    cursor: "pc:5",
    listed: PUBLISHED_ROW,
    target: { kind: "storage" },
    day: DAY,
    descriptorHash: HASH_D,
    projectionGeneration: 7,
    publication: {
      sourceId: "a".repeat(64),
      actorId: "local-operator",
      durable: "created",
      notification: PUBLISHED_ROW,
    },
    ...overrides,
  };
}

interface FakeStream {
  readonly lastEventId: string | undefined;
  readonly lastProjectionGeneration: number | undefined;
  push(envelope: Record<string, unknown>): void;
  deliver(data: string): void;
  eof(): void;
  fail(reason: unknown): void;
}

export interface Harness {
  readonly streams: FakeStream[];
  readonly days: DashboardDayWire[];
  readonly states: SubscriptionState[];
  readonly publications: NotificationArrival[];
  readonly scheduled: number[];
  runScheduled(): void;
  close(): void;
}

function fakeTransport(streams: FakeStream[]): DashboardTransport {
  return {
    requestJson: () => unsupported("requestJson"),
    requestJsonResponse: () => unsupported("requestJsonResponse"),
    requestBinary: () => unsupported("requestBinary"),
    resolveUrl: () => unsupported("resolveUrl"),
    openStream(_path, options): StreamHandle {
      let settle: () => void = () => undefined;
      let reject: (reason: unknown) => void = () => undefined;
      const done = new Promise<void>((resolveDone, rejectDone) => {
        settle = resolveDone;
        reject = rejectDone;
      });
      const deliver = (data: string): void => {
        options.onMessage({ data } satisfies SseMessage);
      };
      streams.push({
        lastEventId: options.lastEventId,
        lastProjectionGeneration: options.lastProjectionGeneration,
        push: (envelope) => deliver(JSON.stringify(envelope)),
        deliver,
        eof: () => settle(),
        fail: (reason) => reject(reason),
      });
      return Object.freeze({ done, close: (): void => settle() });
    },
  };
}

export function subscribe(withPublications = false): Harness {
  const streams: FakeStream[] = [];
  const days: DashboardDayWire[] = [];
  const states: SubscriptionState[] = [];
  const publications: NotificationArrival[] = [];
  const scheduled: number[] = [];
  let pending: (() => void) | undefined;

  const transport = fakeTransport(streams);

  const subscription = subscribeDashboardDay({
    transport,
    day: DAY,
    ...(withPublications ? { publications: { actorId: "local-operator", onPublication: (publication) => publications.push(publication) } } : {}),
    onDay: (day) => days.push(day),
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
    states,
    publications,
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

function unsupported(method: string): never {
  throw new Error(`the subscription fixture does not serve DashboardTransport.${method}`);
}

export async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

export function liveAtCursorTwo(): Harness {
  const harness = subscribe();
  harness.streams[0].push(hello("pc:1"));
  harness.streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(1)]));
  harness.streams[0].push(replacePatch("pc:2", 2));
  assert.equal(harness.days.length, 2);
  return harness;
}

export function assertStopped(harness: Harness, pattern: RegExp): void {
  const state = harness.states.at(-1);
  assert.equal(state?.state, "stopped");
  if (state?.state !== "stopped") return;
  assert.match(state.error?.message ?? "", pattern);
}
