import { isQueueMember } from "../../src/models/dashboard/queue-parent.js";

import assert from "node:assert/strict";
import { afterAll, beforeAll, describe, it } from "vitest";
import { readTimelineRecords } from "../../src/backend/storage/events/timeline-reader.js";
import {
  PERF_FIXTURE_PROFILE,
  seedDashboardPerfFixture,
  type PerfFixture,
} from "./dashboard-fixture.js";

process.env.TZ = "UTC";

let fixture: PerfFixture;

beforeAll(async () => {
  fixture = await seedDashboardPerfFixture();
});

afterAll(async () => {
  await fixture.close();
});

describe("the §7.4 dashboard perf fixture", () => {

  it("puts exactly one operation on the day, with the declared member count", () => {
    const wire = fixture.projection.buildDashboardDayWire(PERF_FIXTURE_PROFILE.day);
    const operations = wire.queueSurfaces.filter((surface) => surface.surfaceKind === "operation");
    assert.equal(operations.length, 1);
    assert.equal(operations[0].runId, fixture.runIds.operationRun);

    const members = wire.queueSurfaces.filter((surface) => isQueueMember(surface));
    assert.equal(members.length, PERF_FIXTURE_PROFILE.operationMemberCount);


    const fold = fixture.projection.runFold(fixture.runIds.operationRun);
    assert.notEqual(fold, undefined);
    assert.equal(fold?.memberRunIds.length, PERF_FIXTURE_PROFILE.operationMemberCount);
  });

  it("scopes by day, so the day filter has something to filter", () => {
    for (const day of PERF_FIXTURE_PROFILE.neighbouringDays) {
      const wire = fixture.projection.buildDashboardDayWire(day);
      assert.equal(wire.queueSurfaces.length, PERF_FIXTURE_PROFILE.neighbouringDayRunCount);
    }
    assert.equal(
      fixture.seeded.neighbouringRunCount,
      PERF_FIXTURE_PROFILE.neighbouringDays.length * PERF_FIXTURE_PROFILE.neighbouringDayRunCount,
    );
  });

  it("writes a note corpus above the declared floor, through the real writer", () => {
    const lines = readTimelineRecords(fixture.runDetail.timeline).records.filter(record => record.payload.kind === "note");
    assert.equal(lines.length, fixture.seeded.noteLines);
    assert.ok(
      lines.length >= PERF_FIXTURE_PROFILE.minimumNoteLines,
      `the corpus holds ${String(lines.length)} lines, below the declared floor`,
    );
  });

  it("carries a realistic terminal mix — settled rows with and without a finished step fact", () => {
    const wire = fixture.projection.buildDashboardDayWire(PERF_FIXTURE_PROFILE.day);
    const statuses = new Set(wire.queueSurfaces.map((surface) => surface.status));
    for (const expected of ["done", "failed", "cancelled", "running", "awaiting-approval", "queued"]) {
      assert.ok(statuses.has(expected as never), `the day serves no ${expected} row`);
    }
    assert.equal(fixture.seeded.receiptCount, PERF_FIXTURE_PROFILE.receiptRunCount);

    const done = wire.queueSurfaces.filter((surface) => surface.status === "done");
    const present = done.filter(surface => surface.facts.state === "present");
    const absent = done.filter(surface => surface.facts.state === "absent");
    assert.ok(present.length > 0 && absent.length > 0);
    assert.equal(present.length, PERF_FIXTURE_PROFILE.factRunCount);
    assert.equal(absent.length, PERF_FIXTURE_PROFILE.daySingles.done - PERF_FIXTURE_PROFILE.factRunCount);
  });

  it("names a measured run that can actually serve a logs page", () => {
    const row = fixture.projection.queueSurface(fixture.runIds.measuredRun);
    assert.notEqual(row, undefined);
    assert.equal(row?.status, "done");
    assert.ok(fixture.sampleRunIds.includes(fixture.runIds.measuredRun));
  });
  it("serves exactly the declared row count for the measured day", () => {
    const wire = fixture.projection.buildDashboardDayWire(PERF_FIXTURE_PROFILE.day);
    assert.equal(wire.queueSurfaces.length, PERF_FIXTURE_PROFILE.dayRunCount);
    assert.equal(fixture.seeded.dayRunCount, PERF_FIXTURE_PROFILE.dayRunCount);
  });
});
