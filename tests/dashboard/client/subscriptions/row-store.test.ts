import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createRowStore } from "../../../../src/dashboard/client/subscriptions/row-store.js";
import type { StreamRow } from "../../../../src/models/dashboard/subscription.js";
import { WireErrorSchema } from "../../../../src/models/dashboard/primitives.js";

const RUN = "3b8f0a1e-2c4d-4e6f-8a9b-0c1d2e3f4a5b";
const panelAt = (rowRevision: number): StreamRow => ({ model: "run-panel", key: RUN, value: { state: "available", detail: { runId: RUN, rowRevision } } } as unknown as StreamRow);

describe("row store delivery", () => {
  it("marks only a panel delivered below the revision its day held for the run", () => {
    const rows = createRowStore();
    rows.open(RUN);
    rows.apply([panelAt(3)], () => 4);
    const below = rows.runPanel(RUN);
    assert.ok(below && rows.deliveredBehindRow(below));
    rows.apply([panelAt(4)], () => 4);
    const level = rows.runPanel(RUN);
    assert.ok(level && !rows.deliveredBehindRow(level));
    rows.apply([panelAt(3)]);
    const unknown = rows.runPanel(RUN);
    assert.ok(unknown && !rows.deliveredBehindRow(unknown), "no day row to compare with, nothing to mark");
  });

  it("does not mark a held panel when the day later moves ahead of it", () => {
    const rows = createRowStore();
    rows.open(RUN);
    rows.apply([panelAt(3)], () => 3);
    const held = rows.runPanel(RUN);
    assert.ok(held && !rows.deliveredBehindRow(held));
  });

  it("remembers a second refusal in a row through another run and a reset, until a good panel", () => {
    const rows = createRowStore();
    const error = { state: "error", code: "DASHBOARD_READ_FAILED", message: "Relay could not load this.", retryable: true };
    const refuse = () => {
      rows.apply([{ model: "run-panel", key: RUN, value: { state: "refused", error } } as unknown as StreamRow]);
      return rows.refusedAgain(RUN);
    };
    rows.open(RUN);
    assert.deepEqual([refuse(), refuse(), refuse()], [false, true, true]);
    rows.apply([panelAt(3)]);
    assert.equal(refuse(), false);
    rows.open(undefined);
    rows.open(RUN);
    assert.deepEqual([refuse(), refuse()], [false, true], "one refusal before another run does not count");
    rows.open(undefined);
    rows.open(RUN);
    assert.deepEqual([rows.refusedAgain(RUN), refuse()], [true, true]);
    rows.reset();
    assert.deepEqual([rows.refusedAgain(RUN), refuse()], [true, true]);
    rows.apply([panelAt(3)]);
    assert.equal(refuse(), false);
  });
});

describe("row store notification status", () => {
  const ready = { state: "ready", pending: 0 } as const;
  const failed = { state: "failed", code: "NOTIFICATION_OBSERVATION_FAILED", pending: 1 } as const;
  const error = WireErrorSchema.parse({ state: "error", code: "DASHBOARD_READ_FAILED", message: "Relay could not load this.", retryable: true });
  const statusRow = (value: Extract<StreamRow, { model: "notification-status" }>["value"]): StreamRow => ({ model: "notification-status", key: "local-operator", value } as StreamRow);

  it("holds the delivered status whatever run is open, and keeps a good one when a read fails", () => {
    const rows = createRowStore();
    assert.equal(rows.notificationStatus(), undefined);
    let notified = 0;
    rows.subscribe(() => { notified += 1; });
    rows.apply([statusRow({ state: "unavailable", error })]);
    assert.deepEqual(rows.notificationStatus(), { unavailable: true }, "a first status that failed holds nothing to show");
    rows.apply([statusRow({ state: "available", value: ready })]);
    assert.deepEqual(rows.notificationStatus(), { status: ready, unavailable: false });
    rows.apply([statusRow({ state: "unavailable", error })]);
    assert.deepEqual(rows.notificationStatus(), { status: ready, unavailable: true }, "the good status stays, marked unavailable");
    rows.apply([statusRow({ state: "available", value: failed })]);
    assert.deepEqual(rows.notificationStatus(), { status: failed, unavailable: false });
    assert.equal(notified, 4);
    rows.reopened();
    rows.reopened();
    assert.deepEqual(rows.notificationStatus(), { status: failed, unavailable: false, stale: true }, "a reopened stream has not delivered it yet");
    assert.equal(notified, 5);
    rows.apply([statusRow({ state: "available", value: ready })]);
    assert.deepEqual(rows.notificationStatus(), { status: ready, unavailable: false });
    rows.reset();
    rows.reopened();
    assert.equal(rows.notificationStatus(), undefined, "a reset drops it with the panels");
  });
});

describe("row store settings", () => {
  const error = WireErrorSchema.parse({ state: "error", code: "DASHBOARD_READ_FAILED", message: "Relay could not load this.", retryable: true });
  const document = (revision: number) => ({ revision, settingsFingerprint: `${String(revision)}`.padStart(64, "a") });
  const available = (revision: number): StreamRow => ({ model: "settings", key: "editable", value: { state: "available", value: document(revision) } } as unknown as StreamRow);
  const unavailable: StreamRow = { model: "settings", key: "editable", value: { state: "unavailable", error } };

  it("replaces the held document only at or above its revision and keeps it when a read fails", () => {
    const rows = createRowStore();
    assert.equal(rows.settings(), undefined);
    rows.apply([unavailable]);
    assert.deepEqual(rows.settings(), { unavailable: true }, "a first row that failed holds nothing to show");
    rows.apply([available(2)]);
    assert.deepEqual(rows.settings(), { document: document(2), unavailable: false });
    rows.apply([available(1)]);
    assert.deepEqual(rows.settings(), { document: document(2), unavailable: false }, "an older document never replaces a newer one");
    rows.apply([unavailable]);
    assert.deepEqual(rows.settings(), { document: document(2), unavailable: true }, "the good document stays, marked unavailable");
    rows.apply([available(2)]);
    assert.deepEqual(rows.settings(), { document: document(2), unavailable: false }, "the same revision read again clears the failure");
    rows.apply([available(3)]);
    assert.equal(rows.settings()?.document?.revision, 3);
    rows.reset();
    assert.equal(rows.settings(), undefined, "a reset drops it with the panels");
  });
});
