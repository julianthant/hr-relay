import { createClientDayFixtures } from "../../support/helpers/dashboard/client-day-fixtures.js";

import assert from "node:assert/strict";
import { describe,it } from "vitest";
import { createDashboardClient,type SubscriptionState } from "../../../src/dashboard/client/index.js";
import { type DashboardDayWire } from "../../../src/models/dashboard/projection.js";

const DAY = "2026-08-03";
const HASH_D = "d".repeat(64);
const RUN_ID = "3b8f0a1e-2c4d-4e6f-8a9b-0c1d2e3f4a5b";

const { surfaceOf: surfaceInput, dayOf: dayInput } = createClientDayFixtures(DAY, HASH_D);

function surfaceOf(rowRevision: number, status = "queued"): Record<string, unknown> {
  return surfaceInput(RUN_ID, rowRevision, "EID 10873698", status);
}

function dayOf(surfaces: readonly Record<string, unknown>[]): DashboardDayWire {
  return dayInput(surfaces, "pc:1");
}

interface ScriptedStream {
  push(envelope: Record<string, unknown>, id?: string): void;
  fail(): void;
  readonly lastEventId: string | undefined;
  readonly lastProjectionGeneration: string | undefined;
}

function scriptedFetch(): {
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  streams: ScriptedStream[];
} {
  const streams: ScriptedStream[] = [];
  const fetchImpl = (input: string, init?: RequestInit): Promise<Response> => {
    void input;
    const headers = new Headers(init?.headers);
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c): void {
        controller = c;
      },
    });
    const stream: ScriptedStream = {
      lastEventId: headers.get("last-event-id") ?? undefined,
      lastProjectionGeneration: headers.get("dashboard-projection-generation") ?? undefined,
      push: (envelope, id) => {
        const idLine = id === undefined ? "" : `id: ${id}\n`;
        controller.enqueue(encoder.encode(`${idLine}data: ${JSON.stringify(envelope)}\n\n`));
      },
      fail: () => controller.error(new Error("connection dropped")),
    };
    streams.push(stream);
    return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
  };
  return { fetchImpl, streams };
}

function hello(cursor: string): Record<string, unknown> {
  return { type: "hello", wireVersion: 1, descriptorHash: HASH_D, projectionGeneration: 7, cursor };
}

function snapshotEnvelope(cursor: string, surfaces: readonly Record<string, unknown>[]): Record<string, unknown> {
  return { type: "snapshot", topic: "dashboard-day", rows: [], position: 0, cursor, payload: { ...dayOf(surfaces), snapshotCursor: cursor } };
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("resumable subscription protocol", () => {
  it("applies snapshot then count-neutral patches, and resumes with Last-Event-ID after a drop", async () => {
    const { fetchImpl, streams } = scriptedFetch();
    const client = createDashboardClient({ baseUrl: "http://bff.test", fetchImpl });
    const days: DashboardDayWire[] = [];
    const states: SubscriptionState[] = [];
    const subscription = client.subscribeDay({
      day: DAY,
      onDay: (day) => days.push(day),
      onState: (state) => states.push(state),
      schedule: (_delay, run) => {
        run();
        return () => undefined;
      },
    });
    await tick();
    streams[0].push(hello("pc:1"), "pc:1");
    streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(1)]), "pc:1");
    streams[0].push({ type: "health", state: "live" });
    streams[0].push({
      type: "change", topic: "dashboard-day", rows: [], cursor: "pc:2", after: "pc:1", position: 0,
      day: { operation: "replace-queue-surface", target: { runId: RUN_ID, rowRevision: 2 }, replacement: surfaceOf(2) },
    }, "pc:2");
    await tick();
    assert.equal(days.length, 2);
    assert.equal(days[1].queueSurfaces[0].rowRevision, 2);

    streams[0].fail();
    await tick();
    await tick();
    assert.equal(streams.length, 2);
    assert.equal(streams[1].lastEventId, "pc:2");
    assert.equal(streams[1].lastProjectionGeneration, "7");
    assert.equal(states.some(({ state }) => state === "reconnecting"), true);
    subscription.close();
  });

  it("forces a fresh snapshot on a cursor gap by reconnecting without Last-Event-ID", async () => {
    const { fetchImpl, streams } = scriptedFetch();
    const client = createDashboardClient({ baseUrl: "http://bff.test", fetchImpl });
    const subscription = client.subscribeDay({
      day: DAY,
      onDay: () => undefined,
      onState: () => undefined,
      schedule: (_delay, run) => {
        run();
        return () => undefined;
      },
    });
    await tick();
    streams[0].push(hello("pc:1"), "pc:1");
    streams[0].push(snapshotEnvelope("pc:1", []), "pc:1");
    streams[0].push({
      type: "change", topic: "dashboard-day", rows: [], cursor: "pc:5", after: "pc:4", position: 0,
      day: { operation: "replace-queue-surface", target: { runId: RUN_ID, rowRevision: 1 }, replacement: surfaceOf(1) },
    }, "pc:5");
    await tick();
    await tick();
    assert.equal(streams.length, 2);
    assert.equal(streams[1].lastEventId, undefined);
    subscription.close();
  });

  it("clears state and resubscribes on reset-required", async () => {
    const { fetchImpl, streams } = scriptedFetch();
    const client = createDashboardClient({ baseUrl: "http://bff.test", fetchImpl });
    const subscription = client.subscribeDay({
      day: DAY,
      onDay: () => undefined,
      onState: () => undefined,
      schedule: (_delay, run) => {
        run();
        return () => undefined;
      },
    });
    await tick();
    streams[0].push(hello("pc:1"), "pc:1");
    streams[0].push(snapshotEnvelope("pc:1", []), "pc:1");
    streams[0].push({ type: "reset-required", reason: "generation-changed", cursor: "pc:2" }, "pc:2");
    await tick();
    await tick();
    assert.equal(streams.length, 2);
    assert.equal(streams[1].lastEventId, undefined);
    subscription.close();
  });

  it("stops loudly on a malformed envelope instead of ignoring it", async () => {
    const { fetchImpl, streams } = scriptedFetch();
    const client = createDashboardClient({ baseUrl: "http://bff.test", fetchImpl });
    const states: SubscriptionState[] = [];
    client.subscribeDay({
      day: DAY,
      onDay: () => undefined,
      onState: (state) => states.push(state),
      schedule: (_delay, run) => {
        run();
        return () => undefined;
      },
    });
    await tick();
    streams[0].push({ type: "mystery-envelope" });
    await tick();
    const last = states.at(-1);
    assert.equal(last?.state, "stopped");
    if (last?.state !== "stopped") assert.fail("expected stopped");
    assert.equal(last.error?.kind, "protocol");
  });
});
