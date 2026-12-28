import assert from "node:assert/strict";
import { it } from "vitest";
import { bucketTimes, analyticsBuckets, analyticsPeriodLabel, bucketCounts, countScale, rowTypicalSeconds, type AnalyticsWorkflow } from "../../../../src/dashboard/surfaces/activity/analytics-model.js";

const workflow: AnalyticsWorkflow = { id: "w", label: "W", done: 3, failed: 1, attention: 0, typicalSeconds: 60, failedAt: [],
  days: [{ date: "2026-09-20", done: 2, failed: 0, attention: 0, seconds: 50 }, { date: "2026-09-22", done: 1, failed: 1, attention: 0, seconds: 70 }] };

it("buckets one bar per day, filling days the report has no row for", () => {
  const buckets = analyticsBuckets({ from: "2026-09-20", to: "2026-09-26" }, [workflow]);
  assert.deepEqual(buckets.map(bucket => bucket.label), ["Sun 20", "Mon 21", "Tue 22", "Wed 23", "Thu 24", "Fri 25", "Sat 26"]);
  assert.deepEqual(buckets.map(bucket => bucket.done + bucket.failed), [2, 0, 2, 0, 0, 0, 0]);
  assert.equal(buckets[2]?.date, "Sep 22, 2026");
});
it("groups a period longer than a month by week", () => {
  const buckets = analyticsBuckets({ from: "2026-08-01", to: "2026-09-26" }, [workflow]);
  assert.equal(buckets.length, 9);
  assert.equal(buckets[0]?.date, "Aug 1 – 7, 2026");
  assert.equal(analyticsPeriodLabel({ from: "2026-08-28", to: "2026-09-26" }), "Aug 28 – Sep 26, 2026");
});
it("names both years when the displayed report spans New Year", () => {
  assert.equal(analyticsPeriodLabel({ from: "2025-12-29", to: "2026-01-04" }), "Dec 29, 2025 – Jan 4, 2026");
});
it("never draws more than 32 bars for a free range", () => {
  assert.ok(analyticsBuckets({ from: "2024-01-01", to: "2026-09-26" }, [workflow]).length <= 32);
});
it("keeps a day without timed runs absent instead of plotting zero", () => {
  const buckets = analyticsBuckets({ from: "2026-09-20", to: "2026-09-22" }, [{ ...workflow, days: [workflow.days[0], { date: "2026-09-21", done: 1, failed: 0, attention: 0, seconds: null }] }]);
  assert.deepEqual(buckets.map(bucket => bucket.typicalSeconds), [50, null, null]);
});
it("never draws more than 32 buckets, even for the full supported range", () => {
  const buckets = analyticsBuckets({ from: "0001-01-01", to: "9999-12-31" }, [workflow]);
  assert.ok(buckets.length <= 32 && buckets.length > 1);
  assert.equal(buckets.at(-1)?.date.endsWith("9999"), true);
  assert.equal(analyticsBuckets({ from: "2026-01-01", to: "2026-12-31" }, [workflow]).length <= 32, true);
});
it("sums a per-day count into the same buckets the run charts draw", () => {
  const range = { from: "2026-08-01", to: "2026-09-26" };
  const buckets = analyticsBuckets(range, []);
  const rows = [{ date: "2026-08-01", count: 2 }, { date: "2026-08-07", count: 3 }, { date: "2026-08-08", count: 4 }, { date: "2026-09-26", count: 5 }];
  const counts = bucketCounts(buckets, rows);
  assert.equal(counts.length, buckets.length);
  assert.deepEqual([counts[0], counts[1], counts.at(-1)], [5, 4, 5]);
  assert.equal(counts.reduce((n, value) => n + value, 0), 14);
});
it("gives a workflow with no run in the period no typical time", () => {
  assert.equal(rowTypicalSeconds({ ...workflow, done: 0, failed: 0, attention: 0, typicalSeconds: 407 }), null);
  assert.equal(rowTypicalSeconds(workflow), 60);
});

it("shows whole run counts for a single run", () => {
  assert.deepEqual(countScale(1).ticks.map(tick => tick.label), ["3", "2", "1", "0"]);
});

it("uses measured runs in the selected workflows for a partial week, never daily medians", () => {
  const range = { from: "2026-08-23", to: "2026-09-22" };
  const weekly = { ...range, from: "2026-08-16" };
  const rows = [
    { day: "2026-09-19", workflowId: "w", terminal: true, durationMs: 1000 },
    { day: "2026-09-20", workflowId: "w", terminal: true, durationMs: 0 },
    { day: "2026-09-20", workflowId: "w", terminal: true, durationMs: 50123 },
    { day: "2026-09-22", workflowId: "w", terminal: true, durationMs: 70000 },
    { day: "2026-09-22", workflowId: "w", terminal: true, durationMs: null },
    { day: "2026-09-22", workflowId: "w", terminal: false, durationMs: 10 },
    { day: "2026-09-22", workflowId: "other", terminal: true, durationMs: 3000 },
  ];
  assert.equal(analyticsBuckets(weekly, [workflow]).at(-1)?.date, "Sep 20 – 22, 2026");
  assert.equal(analyticsBuckets(weekly, [workflow]).at(-1)?.typicalSeconds, null);
  const times = bucketTimes(weekly, rows);
  assert.equal(times.get("w")?.get(5), 50.123);
  assert.equal(times.get(undefined)?.get(5), 3);
  assert.equal(bucketTimes(range, rows).get("w")?.get(28), 0);
});
