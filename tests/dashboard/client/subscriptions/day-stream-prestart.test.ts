import { describe, expect, it } from "vitest";
import { createClientDayFixtures } from "../../../support/helpers/dashboard/client-day-fixtures.js";
import { dayStreamPath, withDayStreamPrestart } from "../../../../src/dashboard/client/subscriptions/day-stream-prestart.js";
import { createShellQueries } from "../../../../src/dashboard/client/queries/shell-queries.js";
import { subscribeDashboardDay } from "../../../../src/dashboard/client/subscriptions/subscription.js";
import type { DashboardTransport, SseMessage, StreamHandle } from "../../../../src/dashboard/client/transport.js";
import type { DashboardDayWire } from "../../../../src/models/dashboard/projection.js";

const DAY = "2026-08-03";
const OTHER_DAY = "2026-08-02";
const HASH = "d".repeat(64);
const RUN_ID = "3b8f0a1e-2c4d-4e6f-8a9b-0c1d2e3f4a5b";
const { surfaceOf, dayOf } = createClientDayFixtures(DAY, HASH);

interface OpenedStream {
  readonly path: string;
  readonly lastEventId: string | undefined;
  closed: boolean;
  push(envelope: Record<string, unknown>): void;
  finish(): void;
  fail(reason: unknown): void;
}

function fakeTransport(bootstrap: () => Promise<unknown> = () => Promise.resolve({})) {
  const opened: OpenedStream[] = [];
  const requested: string[] = [];
  const transport: DashboardTransport = {
    requestJson: path => { requested.push(path); return bootstrap(); },
    requestJsonResponse: () => Promise.reject(new Error("unused")),
    requestBinary: () => Promise.reject(new Error("unused")),
    resolveUrl: path => path,
    openStream: (path, options): StreamHandle => {
      const settled = Promise.withResolvers<void>();
      const stream: OpenedStream = { path, lastEventId: options.lastEventId, closed: false,
        push: envelope => { options.onMessage({ data: JSON.stringify(envelope) } satisfies SseMessage); },
        finish: () => { settled.resolve(); },
        fail: reason => { settled.reject(reason); } };
      opened.push(stream);
      return { done: settled.promise, close: () => { stream.closed = true; settled.resolve(); } };
    },
  };
  return { transport, opened, requested };
}

const hello = (cursor: string) => ({ type: "hello", wireVersion: 1, descriptorHash: HASH, projectionGeneration: 7, cursor });
const snapshot = (cursor: string) => ({ type: "snapshot", topic: "dashboard-day", rows: [], position: 0, cursor,
  payload: { ...dayOf([surfaceOf(RUN_ID, 1, "EID 10873698", "queued")], cursor), projectionGeneration: 7 } });

function subscribe(transport: DashboardTransport, day = DAY) {
  const days: DashboardDayWire[] = [];
  const subscription = subscribeDashboardDay({ transport, day, onDay: next => { days.push(next); }, onState: () => undefined, schedule: () => () => undefined });
  return { days, subscription };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe("day stream prestart", () => {
  it("opens the predicted day's stream with the bootstrap read, before the window asks for it", () => {
    const { transport, opened, requested } = fakeTransport();
    const prestarting = withDayStreamPrestart(transport, () => DAY);
    void prestarting.requestJson("/api/v1/bootstrap");
    expect(opened.map(stream => stream.path)).toEqual([dayStreamPath(DAY)]);
    expect(requested).toEqual(["/api/v1/bootstrap"]);
  });

  it("hands the day subscription the open stream with every frame that arrived before it", async () => {
    const { transport, opened } = fakeTransport();
    const prestarting = withDayStreamPrestart(transport, () => DAY);
    void prestarting.requestJson("/api/v1/bootstrap");
    opened[0]?.push(hello("pc:1"));
    opened[0]?.push(snapshot("pc:1"));
    const { days, subscription } = subscribe(prestarting);
    await flush();
    expect(opened).toHaveLength(1);
    expect(days.map(day => day.day)).toEqual([DAY]);
    subscription.close();
    expect(opened[0]?.closed).toBe(true);
  });

  it("passes frames through once the subscription has claimed the stream", async () => {
    const { transport, opened } = fakeTransport();
    const prestarting = withDayStreamPrestart(transport, () => DAY);
    void prestarting.requestJson("/api/v1/bootstrap");
    const { days } = subscribe(prestarting);
    await flush();
    opened[0]?.push(hello("pc:1"));
    opened[0]?.push(snapshot("pc:1"));
    expect(days).toHaveLength(1);
  });

  it("closes the prestarted stream when the window opens another day", async () => {
    const { transport, opened } = fakeTransport();
    const prestarting = withDayStreamPrestart(transport, () => OTHER_DAY);
    void prestarting.requestJson("/api/v1/bootstrap");
    subscribe(prestarting);
    await flush();
    expect(opened.map(stream => [stream.path, stream.closed])).toEqual([[dayStreamPath(OTHER_DAY), true], [dayStreamPath(DAY), false]]);
  });

  it("never hands a resuming stream the prestarted one", () => {
    const { transport, opened } = fakeTransport();
    const prestarting = withDayStreamPrestart(transport, () => DAY);
    void prestarting.requestJson("/api/v1/bootstrap");
    prestarting.openStream(dayStreamPath(DAY), { lastEventId: "pc:4", onMessage: () => undefined });
    expect(opened.map(stream => [stream.lastEventId, stream.closed])).toEqual([[undefined, true], ["pc:4", false]]);
  });

  it("closes the prestarted stream when the bootstrap read fails", async () => {
    const { transport, opened } = fakeTransport(() => Promise.reject(new Error("bootstrap refused")));
    await expect(withDayStreamPrestart(transport, () => DAY).requestJson("/api/v1/bootstrap")).rejects.toThrow("bootstrap refused");
    expect(opened[0]?.closed).toBe(true);
  });

  it.each(["invalid bootstrap", "replacement bootstrap", "clean EOF"])("discards buffered frames after %s", async reason => {
    const { transport, opened } = fakeTransport();
    const prestarting = withDayStreamPrestart(transport, () => DAY);
    const bootstrap = reason === "invalid bootstrap"
      ? expect(createShellQueries(prestarting).bootstrap()).rejects.toMatchObject({ kind: "schema" })
      : prestarting.requestJson("/api/v1/bootstrap");
    opened[0]?.push(hello("pc:1"));
    opened[0]?.push(snapshot("pc:1"));
    await bootstrap;
    if (reason === "replacement bootstrap") await prestarting.requestJson("/api/v1/bootstrap");
    if (reason === "clean EOF") opened[0]?.finish();
    await flush();
    expect(opened[0]?.closed).toBe(true);
    const { days, subscription } = subscribe(prestarting);
    await flush();
    expect(opened).toHaveLength(2);
    expect(days).toEqual([]);
    subscription.close();
  });

  it("opens a fresh stream for the window when the unclaimed one failed", async () => {
    const { transport, opened } = fakeTransport();
    const prestarting = withDayStreamPrestart(transport, () => DAY);
    void prestarting.requestJson("/api/v1/bootstrap");
    opened[0]?.fail(new Error("stream refused"));
    await flush();
    subscribe(prestarting);
    expect(opened.map(stream => stream.path)).toEqual([dayStreamPath(DAY), dayStreamPath(DAY)]);
  });

  it("hands a claimed stream's failure to the subscription", async () => {
    const { transport, opened } = fakeTransport();
    const prestarting = withDayStreamPrestart(transport, () => DAY);
    void prestarting.requestJson("/api/v1/bootstrap");
    const handle = prestarting.openStream(dayStreamPath(DAY), { onMessage: () => undefined });
    opened[0]?.fail(new Error("stream refused"));
    await expect(handle.done).rejects.toThrow("stream refused");
  });

  it.each([
    ["a second bootstrap read", () => DAY, 2, 1],
    ["no predicted day", () => undefined, 1, 0],
  ])("opens no further stream for %s", (_case, predict, reads, streams) => {
    const { transport, opened } = fakeTransport();
    const prestarting = withDayStreamPrestart(transport, predict);
    for (let read = 0; read < reads; read++) void prestarting.requestJson("/api/v1/bootstrap");
    expect(opened).toHaveLength(streams);
  });

  it("leaves the transport unchanged without a day prediction", () => {
    const { transport } = fakeTransport();
    expect(withDayStreamPrestart(transport, undefined)).toBe(transport);
  });
});
