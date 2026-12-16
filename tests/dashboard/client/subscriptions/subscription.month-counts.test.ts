import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createClientDayFixtures } from "../../../support/helpers/dashboard/client-day-fixtures.js";
import { subscribeDashboardDay } from "../../../../src/dashboard/client/subscriptions/subscription.js";
import type { DashboardTransport, SseMessage, StreamHandle } from "../../../../src/dashboard/client/transport.js";
import type { DashboardDayWire } from "../../../../src/models/dashboard/projection.js";
import { LocalDateSchema } from "../../../../src/rules/identity/ids.js";

const DAY = LocalDateSchema.parse("2026-08-03");
const OTHER_DAY = LocalDateSchema.parse("2026-08-04");
const HASH_D = "d".repeat(64);
const RUN_ID = "3b8f0a1e-2c4d-4e6f-8a9b-0c1d2e3f4a5b";
const { surfaceOf, dayOf } = createClientDayFixtures(DAY, HASH_D);

const hello = (cursor: string) => ({ type: "hello", wireVersion: 1, descriptorHash: HASH_D, projectionGeneration: 7, cursor });
const day = (cursor: string, monthCounts: DashboardDayWire["monthCounts"]) => ({
  ...dayOf([surfaceOf(RUN_ID, 1, "EID 10873698", "queued")], cursor), monthCounts,
});
const pendingSnapshot = (cursor: string) => ({
  type: "snapshot", topic: "dashboard-day", cursor, position: 0, rows: [], monthCountsPending: true, payload: day(cursor, []),
});
const countsChange = (cursor: string, after: string, monthCountResult: object) => ({
  type: "change", topic: "dashboard-day", cursor, after, position: 0, rows: [], monthCountResult,
});

function harness() {
  const paths: string[] = [];
  const delivered: { day: DashboardDayWire; cursor: string | undefined; monthCounts: string | undefined }[] = [];
  let push: (envelope: object) => void = () => undefined;
  const transport = { openStream(path: string, options: Readonly<{ onMessage: (message: SseMessage) => void }>): StreamHandle {
    paths.push(path);
    push = envelope => options.onMessage({ data: JSON.stringify(envelope) });
    return { close: () => undefined, done: new Promise<void>(() => undefined) };
  } } as unknown as DashboardTransport;
  subscribeDashboardDay({ transport, day: DAY,
    onDay: (next, cursor, monthCounts) => { delivered.push({ day: next, cursor, monthCounts }); }, onState: () => undefined });
  return { paths, delivered, push: (envelope: object) => { push(envelope); } };
}

describe("dashboard day subscription — deferred month counts", () => {
  it("opens the day stream asking for deferred month counts", () => {
    assert.deepEqual(harness().paths, [`/events/v1?topics=dashboard-day:${DAY}&deferMonthCounts=true`]);
  });

  it("delivers the day from the first snapshot as pending, with no counts shown", () => {
    const h = harness();
    h.push(hello("pc:1"));
    h.push(pendingSnapshot("pc:1"));
    assert.equal(h.delivered.length, 1);
    assert.equal(h.delivered[0]?.monthCounts, "pending");
    assert.deepEqual(h.delivered[0]?.day.monthCounts, []);
    assert.equal(h.delivered[0]?.day.queueSurfaces.length, 1);
  });

  it("merges the proved counts once, keeping the day rows and moving the cursor", () => {
    const h = harness();
    h.push(hello("pc:1"));
    h.push(pendingSnapshot("pc:1"));
    const value = [{ day: DAY, count: 1 }, { day: OTHER_DAY, count: 3 }];
    h.push(countsChange("pc:2", "pc:1", { state: "available", value }));
    assert.equal(h.delivered.length, 2);
    assert.equal(h.delivered[1]?.monthCounts, "ready");
    assert.equal(h.delivered[1]?.cursor, "pc:2");
    assert.deepEqual(h.delivered[1]?.day.monthCounts, value);
    assert.deepEqual(h.delivered[1]?.day.queueSurfaces, h.delivered[0]?.day.queueSurfaces);
  });

  it("reports unavailable counts without inventing any", () => {
    const h = harness();
    h.push(hello("pc:1"));
    h.push(pendingSnapshot("pc:1"));
    h.push(countsChange("pc:2", "pc:1", { state: "unavailable", code: "DASHBOARD_READ_FAILED" }));
    assert.equal(h.delivered[1]?.monthCounts, "unavailable");
    assert.deepEqual(h.delivered[1]?.day.monthCounts, []);
  });

  it("treats a snapshot that carries its counts as ready", () => {
    const h = harness();
    h.push(hello("pc:1"));
    h.push({ type: "snapshot", topic: "dashboard-day", cursor: "pc:1", position: 0, rows: [], payload: day("pc:1", [{ day: DAY, count: 1 }]) });
    assert.equal(h.delivered[0]?.monthCounts, "ready");
  });
});
