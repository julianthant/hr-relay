export const commit = "a".repeat(40);
export const receipt = {
  gate: "G2", commit, profile: "development", freshCopy: true,
  shapes: [
    { shape: "A", verdict: "pass", runCount: 5, ranges: { readyMs: [2_000, 3_000], addedRssMiB: [230, 260] } },
    { shape: "B", verdict: "fail", runCount: 5, ranges: { readyMs: [5_500, 6_000], addedRssMiB: [370, 410] } },
  ],
};

const click = { start: 0, end: 400 };
export const work = { start: 10, end: 550 };
export const scan = { start: 20, end: 30, cached: false };
export const sample = { click, search: work, calendar: work, settings: work, sse: { ...work, firstFrameMs: 500 } };
export const run = {
  baseline: [{ start: 0, end: 100 }],
  uncontendedSse: [{ start: 0, end: 100, firstFrameMs: 100 }],
  contention: [sample],
  metrics: { stallMs: 20, stallSamples: 1, scans: [scan], scanFailures: 0 },
  startLoad: [0, 0, 0], endLoad: [0, 0, 0],
};

export const startupReport = (firstReads: Record<string, number>) => ({
  shape: "A" as const, readyMs: 5_000, addedRssBytes: 350 * 1024 * 1024, firstReads,
  rssBeforeBytes: 1, rssReadyBytes: 1, rssAfterReadBytes: 1, historyArchive: true, cursorOffset: 0, timelineHighWater: 0,
});
