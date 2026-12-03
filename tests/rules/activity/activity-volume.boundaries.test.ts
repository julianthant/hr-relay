import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { ActivityVolumeGranularity } from "../../../src/models/dashboard/activity-volume.js";
import { buildActivityVolumeBoundarySkeleton } from "../../../src/rules/activity/activity-volume.js";

function assertBoundaries(
  range: { from: string; to: string },
  timeZone: string,
  granularity: ActivityVolumeGranularity,
  boundaries: readonly string[],
): void {
  assert.deepEqual(buildActivityVolumeBoundarySkeleton(range, timeZone), {
    timeZone,
    granularity,
    interval: { start: boundaries[0], endExclusive: boundaries.at(-1) },
    buckets: boundaries.slice(1).map((endExclusive, index) => ({
      start: boundaries[index],
      endExclusive,
    })),
  });
}

describe.each([
  {
    timeZone: "America/Los_Angeles",
    standardOffset: "-08:00",
    daylightOffset: "-07:00",
    hoursBeforeThree: ["00", "01"],
  },
  {
    timeZone: "Asia/Kolkata",
    standardOffset: "+05:30",
    daylightOffset: "+05:30",
    hoursBeforeThree: ["00", "01", "02"],
  },
])("Activity volume boundaries in $timeZone", ({
  timeZone, standardOffset, daylightOffset, hoursBeforeThree,
}) => {
  it("pins the hourly buckets on the date Los Angeles moves its clocks forward", () => {
    const date = "2024-03-10";
    const hoursFromThree = [
      "03", "04", "05", "06", "07", "08", "09", "10", "11", "12", "13",
      "14", "15", "16", "17", "18", "19", "20", "21", "22", "23",
    ];

    assertBoundaries({ from: date, to: date }, timeZone, "hourly", [
      ...hoursBeforeThree.map((hour) => `${date}T${hour}:00:00.000${standardOffset}`),
      ...hoursFromThree.map((hour) => `${date}T${hour}:00:00.000${daylightOffset}`),
      `2024-03-11T00:00:00.000${daylightOffset}`,
    ]);
  });

  it.each([
    {
      granularity: "daily",
      range: { from: "2024-02-28", to: "2024-03-11" },
      midnights: [
        ["2024-02-28", standardOffset],
        ["2024-02-29", standardOffset],
        ["2024-03-01", standardOffset],
        ["2024-03-02", standardOffset],
        ["2024-03-03", standardOffset],
        ["2024-03-04", standardOffset],
        ["2024-03-05", standardOffset],
        ["2024-03-06", standardOffset],
        ["2024-03-07", standardOffset],
        ["2024-03-08", standardOffset],
        ["2024-03-09", standardOffset],
        ["2024-03-10", standardOffset],
        ["2024-03-11", daylightOffset],
        ["2024-03-12", daylightOffset],
      ],
    },
    {
      granularity: "weekly",
      range: { from: "2024-02-28", to: "2024-04-04" },
      midnights: [
        ["2024-02-28", standardOffset],
        ["2024-03-03", standardOffset],
        ["2024-03-10", standardOffset],
        ["2024-03-17", daylightOffset],
        ["2024-03-24", daylightOffset],
        ["2024-03-31", daylightOffset],
        ["2024-04-05", daylightOffset],
      ],
    },
    {
      granularity: "monthly",
      range: { from: "2024-02-29", to: "2024-08-30" },
      midnights: [
        ["2024-02-29", standardOffset],
        ["2024-03-01", standardOffset],
        ["2024-04-01", daylightOffset],
        ["2024-05-01", daylightOffset],
        ["2024-06-01", daylightOffset],
        ["2024-07-01", daylightOffset],
        ["2024-08-01", daylightOffset],
        ["2024-08-31", daylightOffset],
      ],
    },
    {
      granularity: "yearly",
      range: { from: "2024-02-29", to: "2026-03-10" },
      midnights: [
        ["2024-02-29", standardOffset],
        ["2025-01-01", standardOffset],
        ["2026-01-01", standardOffset],
        ["2026-03-11", daylightOffset],
      ],
    },
  ] as const)("pins $granularity buckets from $range.from through $range.to", ({ granularity, range, midnights }) => {
    assertBoundaries(range, timeZone, granularity, midnights.map(([date, offset]) => `${date}T00:00:00.000${offset}`));
  });
});
