import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { DESCRIPTORS } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { appVersionTag, elapsedSecondsBetween, fmtAppVersion, runTiming, versionTag } from "../../../../../src/dashboard/surfaces/shared/status/format.js";
import { isTerminalQueueStatus } from "../../../../../src/models/dashboard/projection.js";

const BOOTSTRAP_INSTANT = "2026-08-20T15:03:32.000Z";
const RUN_STARTED = "2026-08-20T15:12:17.000Z";

describe("a backwards elapsed is drawn, not clamped", () => {
  it("returns the SIGNED interval so 'the clock is behind' cannot read as 'just now'", () => {
    assert.equal(elapsedSecondsBetween(RUN_STARTED, BOOTSTRAP_INSTANT), -525);
    assert.equal(elapsedSecondsBetween(BOOTSTRAP_INSTANT, RUN_STARTED), 525);
    assert.equal(elapsedSecondsBetween("2026-08-20T15:03:32.000Z", "2026-08-20T15:03:31.000Z"), -1);
  });

});

const STARTED = "2026-08-04T07:06:26.828Z";

const ENDED = "2026-08-04T07:20:59.888Z";

const MUCH_LATER = "2026-08-04T09:53:00.000Z";

const terminalRow = {
  status: "done",
  startedAt: STARTED,
  endedAt: { state: "present", value: ENDED },
} as const;

describe("queue row timing", () => {
  it("shows a settled run's DURATION, not the time since it started", () => {
    const timing = runTiming(terminalRow, MUCH_LATER, isTerminalQueueStatus);
    assert.deepEqual(timing, { text: "14m 33s" });
  });

  it("does not move as the browser clock advances past a terminal run", () => {
    const first = runTiming(terminalRow, ENDED, isTerminalQueueStatus);
    const hoursLater = runTiming(terminalRow, "2026-08-04T23:59:00.000Z", isTerminalQueueStatus);
    assert.deepEqual(first, hoursLater);
  });

  it("keeps live elapsed for a run that is genuinely still in flight", () => {
    const timing = runTiming(
      { status: "running", startedAt: STARTED, endedAt: { state: "absent", reason: "run is running and has not ended" } },
      "2026-08-04T07:07:26.828Z",
      isTerminalQueueStatus,
    );
    assert.deepEqual(timing, { text: "1m 00s" });
  });

  it("keeps counting for a parked run — blocked and awaiting-approval have not ended", () => {
    for (const status of ["blocked", "awaiting-approval"]) {
      const timing = runTiming(
        { status, startedAt: STARTED, endedAt: { state: "absent", reason: `run is ${status} and has not ended` } },
        "2026-08-04T07:08:26.828Z",
        isTerminalQueueStatus,
      );
      assert.deepEqual(timing, { text: "2m 00s" }, status);
    }
  });

  it("shows no timer at all for a run that has started nothing", () => {
    assert.equal(
      runTiming(
        { status: "queued", startedAt: STARTED, endedAt: { state: "absent", reason: "run is queued and has not ended" } },
        MUCH_LATER,
        isTerminalQueueStatus,
      ),
      undefined,
    );
  });

  it("renders an explicit unknown — never `now` — when a terminal row carries no end instant", () => {
    const timing = runTiming(
      {
        status: "failed",
        startedAt: STARTED,
        endedAt: { state: "absent", reason: "neither authority nor its run span recorded an end instant" },
      },
      MUCH_LATER,
      isTerminalQueueStatus,
    );
    assert.deepEqual(timing, {
      text: "duration unknown",
      title: "neither authority nor its run span recorded an end instant",
    });
    for (const status of ["done", "partial", "cancelled"]) {
      const ended = { status, startedAt: STARTED, endedAt: { state: "absent", reason: "no end instant" } } as const;
      assert.deepEqual(runTiming(ended, MUCH_LATER, isTerminalQueueStatus), { text: "duration unknown", title: "no end instant" }, status);
    }
  });
});

describe("the descriptor version in Run Modal facts", () => {
  it("prints the stored integer with no fabricated minor version", () => {
    for (const descriptor of DESCRIPTORS) {
      const tag = versionTag(descriptor.version);
      assert.equal(tag, `v${String(descriptor.version)}`, `${descriptor.id} footer tag`);
      assert.doesNotMatch(tag, /\./u, `${descriptor.id} has no recorded minor version`);
    }
    assert.equal(versionTag(12), "v12");
  });
});

describe("app version tag", () => {
  it("prints the two components the tooltip beside it explains", () => {
    assert.equal(fmtAppVersion("0.1.0"), "0.1");
    assert.equal(appVersionTag("0.1.0"), "app 0.1");
    assert.equal(appVersionTag("12.34.56-rc.1"), "app 12.34");
    assert.equal(appVersionTag("3.1"), "app 3.1");
  });

  it("THROWS on a shape it does not recognise rather than printing the raw string", () => {
    for (const bad of ["", "1", "v1.2", "1.x", "one.two", ".1"]) {
      assert.throws(() => fmtAppVersion(bad), /is not MAJOR\.MINOR/u, `expected "${bad}" to be refused`);
    }
  });
});
