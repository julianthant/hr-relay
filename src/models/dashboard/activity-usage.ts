import { z } from "zod";
import { isValidActivityTimeZone } from "../../rules/activity/activity-time-zone.js";
import { ACTIVITY_VOLUME_MAX_YEAR_BUCKETS, ActivityVolumeInstantSchema } from "../../rules/activity/activity-volume.js";

const AssistantUnrecordedCountSchema = z.strictObject({ state: z.literal("unavailable"), reason: z.literal("not-recorded") });
export const ActivityAssistantUsageSchema = z.strictObject({
  assistantMessages: z.strictObject({
    state: z.literal("retained-history"),
    days: z.array(z.strictObject({ day: z.iso.date(), count: z.number().int().nonnegative() })).min(1),
  }),
  assistantTools: AssistantUnrecordedCountSchema,
  assistantActions: z.strictObject({
    state: z.literal("retained-history"),
    days: z.array(z.strictObject({ day: z.iso.date(), proposed: z.number().int().nonnegative() })).min(1),
    approved: AssistantUnrecordedCountSchema,
  }),
});
export type ActivityAssistantUsage = z.infer<typeof ActivityAssistantUsageSchema>;

export const ActivityVolumeGranularitySchema = z.enum([
  "hourly", "daily", "weekly", "monthly", "yearly",
]);

export const ActivityTimeZoneSchema = z.string().min(1).refine(isValidActivityTimeZone, "must be a valid IANA time zone");
const ActivityVolumeIntervalSchema = z.strictObject({
  start: ActivityVolumeInstantSchema,
  endExclusive: ActivityVolumeInstantSchema,
});
const ActivityVolumeBucketSchema = z.strictObject({
  start: ActivityVolumeInstantSchema,
  endExclusive: ActivityVolumeInstantSchema,
  runs: z.number().int().nonnegative(),
});

export const ActivityVolumeSchema = z.strictObject({
  state: z.literal("complete"),
  timeZone: ActivityTimeZoneSchema,
  granularity: ActivityVolumeGranularitySchema,
  interval: ActivityVolumeIntervalSchema,
  coveredRuns: z.number().int().nonnegative(),
  buckets: z.array(ActivityVolumeBucketSchema).min(1).max(ACTIVITY_VOLUME_MAX_YEAR_BUCKETS),
}).superRefine(function validateActivityVolume(volume, context) {
  const intervalStart = Date.parse(volume.interval.start);
  const intervalEnd = Date.parse(volume.interval.endExclusive);
  if (intervalStart >= intervalEnd) {
    context.addIssue({ code: "custom", path: ["interval"], message: "volume interval must have positive duration" });
  }

  let expectedStart = intervalStart;
  let bucketTotal = 0;
  for (const [index, bucket] of volume.buckets.entries()) {
    const start = Date.parse(bucket.start);
    const end = Date.parse(bucket.endExclusive);
    if (start >= end) {
      context.addIssue({ code: "custom", path: ["buckets", index], message: "bucket interval must have positive duration" });
    }
    if (start !== expectedStart) {
      context.addIssue({ code: "custom", path: ["buckets", index, "start"], message: "buckets must be ordered, contiguous, and clipped to the overall interval" });
    }
    if (start < intervalStart || end > intervalEnd) {
      context.addIssue({ code: "custom", path: ["buckets", index], message: "bucket interval must be contained by the overall interval" });
    }
    expectedStart = end;
    bucketTotal += bucket.runs;
  }
  if (expectedStart !== intervalEnd) {
    context.addIssue({ code: "custom", path: ["buckets"], message: "buckets must cover the overall interval without gaps or overlap" });
  }
  if (bucketTotal !== volume.coveredRuns) {
    context.addIssue({ code: "custom", path: ["coveredRuns"], message: `bucket counts sum to ${String(bucketTotal)} but volume covers ${String(volume.coveredRuns)} runs` });
  }
});
export type ActivityVolume = z.infer<typeof ActivityVolumeSchema>;
