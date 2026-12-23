import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { notificationsSample } from "../../../support/fixtures/dashboard/notifications-sample.js";
import { applyNotificationReads, notificationAge, notificationLead, shortAge, withCommandNotices, type NotificationItem, type NotificationsState } from "../../../../src/dashboard/surfaces/notifications/notifications-view-model.js";

function ready(state: NotificationsState) {
  if (state.state !== "ready") throw new Error("Expected ready notifications");
  return state;
}

describe("notification preview reads", () => {
  it("updates only the exact item, preserving peer identity and the fixture", () => {
    const state = ready(notificationsSample("normal"));
    const [selected, ...peers] = state.items;
    const updated = ready(applyNotificationReads(state, { [selected.id]: true, "sample-gap": true, missing: true }));
    assert.equal(updated.items.length, 4);
    assert.deepEqual(updated.items[0], { ...selected, read: true });
    assert.equal(updated.items.filter(item => !item.read).length, 2);
    peers.forEach((peer, index) => assert.equal(updated.items[index + 1], peer));
    assert.equal(updated.pinned, state.pinned);
    assert.equal(selected.read, false);

    const unchanged = ready(applyNotificationReads(updated, { [selected.id]: true }));
    assert.equal(unchanged.items[0], updated.items[0]);
    const restored = ready(applyNotificationReads(updated, { [selected.id]: false }));
    assert.deepEqual(restored, state);
    assert.equal(restored.items.filter(item => !item.read).length, 3);
  });

  it("keeps non-ready inbox states when applying read overrides", () => {
    for (const scenario of ["loading", "unavailable"]) {
      const state = notificationsSample(scenario);
      assert.equal(state.state, scenario);
      assert.equal(applyNotificationReads(state, { "sample-verification": true }), state);
    }
    assert.throws(() => notificationsSample("unknown"), /notification-sample-missing/);
  });
});

describe("local command notices", () => {
  const recovery: NotificationItem = { id: "command:k", kind: "command", priority: true, standing: true, title: "Result unconfirmed", subject: "", workflow: "", detail: "1 run",
    tone: "warning", age: "Just now", read: false, action: "", destination: { kind: "none" } };

  it("prepends local notices to ready inbox rows while preserving their identities", () => {
    const state = ready(notificationsSample("normal"));
    const merged = ready(withCommandNotices(state, [recovery]));
    assert.equal(merged.items[0], recovery);
    assert.equal(merged.items.length, state.items.length + 1);
    state.items.forEach((item, index) => assert.equal(merged.items[index + 1], item));
    assert.equal(merged.pinned, state.pinned);
  });

  it("preserves the served inbox when there are no local notices", () => {
    for (const scenario of ["normal", "loading", "unavailable"]) {
      const state = notificationsSample(scenario);
      assert.equal(withCommandNotices(state, []), state);
    }
  });
});

describe("notification row lead", () => {
  const reason = "This task stopped for an unknown reason. Open the run in Logs.";
  const row: NotificationItem = { id: "run:1", kind: "run", priority: true, title: "Run failed", subject: "Jane Doe", workflow: "Separations", detail: reason,
    tone: "danger", age: "Just now", read: false, action: "Open log", destination: { kind: "none" } };

  it("keeps the whole reason and leads with the name", () => {
    const { lead, parts } = notificationLead(row);
    assert.equal(lead, "Jane Doe");
    assert.deepEqual(parts, ["Separations", reason]);
  });

  it("does not title a row with a bare employee ID", () => {
    const { lead, parts } = notificationLead({ ...row, subject: "48201937" });
    assert.equal(lead, "Separations");
    assert.deepEqual(parts, ["ID 48201937", reason]);
  });

  it("falls back to the title when no subject is known", () => {
    assert.equal(notificationLead({ ...row, subject: "", workflow: "" }).lead, "Run failed");
  });
});

it.each([
  ["2026-08-02T00:00:00Z"],
  ["2026-08-02T23:59:59Z"],
])("shows one elapsed day in the singular at %s", now => {
  assert.equal(notificationAge("2026-08-01T00:00:00Z", now), "1 day ago");
});

it.each([
  ["2026-08-01T23:59:59Z", "23 hr ago"],
  ["2026-08-03T00:00:00Z", "2 days ago"],
])("keeps hours and plural days beside the singular day at %s", (now, expected) => {
  assert.equal(notificationAge("2026-08-01T00:00:00Z", now), expected);
});

it("writes a short age with one unit at every boundary", () => {
  assert.deepEqual([0, 1, 59, 60, 1439, 1440, 4320].map(shortAge), ["now", "1m", "59m", "1h", "23h", "1d", "3d"]);
});
