import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createClientDayFixtures } from "../../support/helpers/dashboard/client-day-fixtures.js";
import { HELD_MONTHS_LIMIT, noteRunData, subscribeRunData } from "../../../src/dashboard/state/run-data-changes.js";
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

  it("treats a month whose held counts were dropped as changed, even when it returns empty", () => {
    const client = {};
    let notified = 0;
    const august = frame([{ day: OTHER_DAY, count: 2 }]);
    noteRunData(client, august, august, "ready");
    for (let index = 1; index <= HELD_MONTHS_LIMIT; index += 1) {
      const day = LocalDateSchema.parse(`${2026 + Math.floor((index + 7) / 12)}-${String((index + 7) % 12 + 1).padStart(2, "0")}-03`);
      const other = { ...frame([]), day };
      noteRunData(client, other, other, "ready");
    }
    subscribeRunData(client, { from: OTHER_DAY, to: OTHER_DAY, version: 0 }, () => { notified += 1; });
    const emptied = frame([]);
    noteRunData(client, emptied, emptied, "ready");
    assert.equal(notified, 1);
    noteRunData(client, emptied, emptied, "ready");
    assert.equal(notified, 1);
  });
});
