import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createRowStore } from "../../../../src/dashboard/client/subscriptions/row-store.js";
import { subscribeDashboardDay } from "../../../../src/dashboard/client/subscriptions/subscription.js";
import type { DashboardTransport, SseMessage, StreamHandle } from "../../../../src/dashboard/client/transport.js";
import { StreamRowSchema, type StreamRow } from "../../../../src/models/dashboard/subscription.js";
import { DAY, hello, snapshotEnvelope, surfaceOf } from "./subscription.harness.js";

const RUN = "3b8f0a1e-2c4d-4e6f-8a9b-0c1d2e3f4a5b";
const failedRead = (): StreamRow => StreamRowSchema.parse({ model: "run-panel", key: RUN,
  value: { state: "refused", error: { state: "error", code: "DASHBOARD_READ_FAILED", message: "fixture", retryable: true } } });

function openStream(run?: string) {
  const opened: { path: string; lastEventId: string | undefined; push(envelope: object): void }[] = [];
  const rows = createRowStore();
  const days: string[] = [];
  const transport = { openStream(path: string, options: Readonly<{ lastEventId?: string; onMessage: (message: SseMessage) => void }>): StreamHandle {
    opened.push({ path, lastEventId: options.lastEventId, push: envelope => options.onMessage({ data: JSON.stringify(envelope) }) });
    return { close: () => undefined, done: new Promise<void>(() => undefined) };
  } } as unknown as DashboardTransport;
  const subscription = subscribeDashboardDay({ transport, day: DAY, rows, run, onDay: day => days.push(day.day), onState: () => undefined });
  opened[0]?.push(hello("pc:5"));
  opened[0]?.push({ ...snapshotEnvelope("pc:5", [surfaceOf(1)]), rows: run === undefined ? [] : [failedRead()] });
  return { opened, rows, days, subscription };
}

describe("reading the open run again", () => {
  it("reopens the stream for the same run at the held cursor and drops the failed read", () => {
    const h = openStream(RUN);
    assert.equal(h.rows.runPanel(RUN)?.state, "refused");
    assert.equal(h.rows.reread(), true);
    assert.equal(h.opened.length, 2);
    assert.equal(h.opened[1]?.path, h.opened[0]?.path);
    assert.equal(h.opened[1]?.lastEventId, "pc:5");
    assert.equal(h.rows.runPanel(RUN), undefined);
    assert.equal(h.days.length, 1);
  });

  it("asks for nothing when no run is open", () => {
    const h = openStream();
    assert.equal(h.rows.reread(), false);
    assert.equal(h.opened.length, 1);
  });

  it("keeps the failed read once the stream is closed", () => {
    const h = openStream(RUN);
    h.subscription.close();
    assert.equal(h.rows.reread(), false);
    assert.equal(h.opened.length, 1);
    assert.equal(h.rows.runPanel(RUN)?.state, "refused");
  });
});
