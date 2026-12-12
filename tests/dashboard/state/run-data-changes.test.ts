import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createClientDayFixtures } from "../../support/helpers/dashboard/client-day-fixtures.js";
import { noteRunData, subscribeRunData } from "../../../src/dashboard/state/run-data-changes.js";
import type { DashboardDayWire } from "../../../src/models/dashboard/projection.js";
import { LocalDateSchema } from "../../../src/rules/identity/ids.js";

const DAY = LocalDateSchema.parse("2026-08-03");
const OTHER_DAY = LocalDateSchema.parse("2026-08-04");
const { dayOf } = createClientDayFixtures(DAY, "d".repeat(64));
const frame = (monthCounts: DashboardDayWire["monthCounts"]): DashboardDayWire => ({ ...dayOf([], "pc:1"), monthCounts });

describe("noteRunData month counts", () => {
  it("does not read a pending frame's empty counts as every day losing its runs", () => {
    const client = {};
    let notified = 0;
    const first = frame([{ day: DAY, count: 1 }, { day: OTHER_DAY, count: 2 }]);
    noteRunData(client, first, undefined, "ready");
    subscribeRunData(client, { from: "2026-08-01", to: "2026-08-31", version: 0 }, () => { notified += 1; });
    noteRunData(client, frame([]), first, "pending");
    assert.equal(notified, 0);
    noteRunData(client, frame([{ day: DAY, count: 1 }, { day: OTHER_DAY, count: 2 }]), first, "ready");
    assert.equal(notified, 0);
  });

  it("notes only the day whose count changed once the proved counts arrive", () => {
    const client = {};
    let notified = 0;
    const first = frame([{ day: DAY, count: 1 }, { day: OTHER_DAY, count: 2 }]);
    noteRunData(client, first, undefined, "ready");
    subscribeRunData(client, { from: OTHER_DAY, to: OTHER_DAY, version: 0 }, () => { notified += 1; });
    noteRunData(client, frame([]), first, "pending");
    noteRunData(client, frame([{ day: DAY, count: 1 }, { day: OTHER_DAY, count: 3 }]), first, "ready");
    assert.equal(notified, 1);
  });

  it("ignores counts of an unavailable result", () => {
    const client = {};
    let notified = 0;
    const first = frame([{ day: DAY, count: 1 }]);
    noteRunData(client, first, undefined, "ready");
    subscribeRunData(client, { from: "2026-08-01", to: "2026-08-31", version: 0 }, () => { notified += 1; });
    noteRunData(client, frame([]), first, "unavailable");
    assert.equal(notified, 0);
  });
});
