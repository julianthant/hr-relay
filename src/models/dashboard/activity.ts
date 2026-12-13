import { z } from "zod";
import { BrowserSystemIdSchema, FingerprintSchema, IsoInstantSchema, NonNegativeIntSchema, RunIdSchema } from "../../rules/identity/ids.js";
import { DashboardWireVersionSchema } from "./primitives.js";
import { QueueStatusSchema } from "./projection.js";
import { RowShapeSchema } from "../workflow/presentation-vocabulary.js";
import { RunReceiptResultSchema } from "../trust/receipt-vocabulary.js";
import { ActivityPopulationBrowseSchema } from "./activity-browse.js";
import {
  ActivityOutcomeSplitSchema, ActivityMedianDurationSchema, ActivityDayTotalSchema,
  ActivityCompletionSchema, ActivityPeopleTotalSchema,
} from "./activity-totals.js";
import {
  ActivityWorkflowTotalSchema, ActivityCategoryTotalSchema, ActivityStatusTotalSchema,
  ActivityOutcomeTotalSchema, ActivityFailureTotalSchema, ActivityDurationsSchema,
} from "./activity-workflows.js";
import { ActivityAssistantUsageSchema, ActivityVolumeSchema, type ActivityVolumeGranularitySchema } from "./activity-usage.js";
import { validateRange, validateRunTotals, validateCompletion, validateWorkflowTotals } from "./activity-run-checks.js";
import { validateCategories, validateDays, validateWorkflowDays } from "./activity-breakdown-checks.js";

export { ActivityPopulationBrowseSchema } from "./activity-browse.js";

export { ACTIVITY_VOLUME_MAX_YEAR_BUCKETS, ACTIVITY_VOLUME_WEEK_STARTS_ON, ActivityVolumeInstantSchema } from "../../rules/activity/activity-volume.js";

export const ActivityLedgerSystemTotalSchema = z.strictObject({
  system: BrowserSystemIdSchema,
  entries: z.number().int().positive(),
  prod: z.number().int().nonnegative(),
  test: z.number().int().nonnegative(),
}).superRefine((row, context) => {
  if (row.prod + row.test !== row.entries) {
    context.addIssue({
      code: "custom",
      path: ["entries"],
      message: `ledger system ${row.system} counts ${String(row.entries)} entries but splits into `
        + `${String(row.prod)} production and ${String(row.test)} test`,
    });
  }
});
export type ActivityLedgerSystemTotal = z.infer<typeof ActivityLedgerSystemTotalSchema>;

export const ActivityLedgerBlockSchema = z.strictObject({
  systems: z.array(ActivityLedgerSystemTotalSchema),
});
export type ActivityLedgerBlock = z.infer<typeof ActivityLedgerBlockSchema>;

export const ActivityReportWireSchema = z.strictObject({
  wireVersion: DashboardWireVersionSchema,
  from: z.iso.date(),
  to: z.iso.date(),
  generatedAt: IsoInstantSchema,
  ...ActivityAssistantUsageSchema.shape,
  totalRuns: z.number().int().nonnegative(),
  terminalRuns: z.number().int().nonnegative(),
  inFlightRuns: z.number().int().nonnegative(),
  people: ActivityPeopleTotalSchema,
  completion: ActivityCompletionSchema,
  outcomeSplit: ActivityOutcomeSplitSchema,
  typicalMedian: ActivityMedianDurationSchema,
  days: z.array(ActivityDayTotalSchema),
  volume: ActivityVolumeSchema.optional(),
  workflows: z.array(ActivityWorkflowTotalSchema),
  categories: z.array(ActivityCategoryTotalSchema),
  statuses: z.array(ActivityStatusTotalSchema),
  outcomes: z.array(ActivityOutcomeTotalSchema),
  failures: z.array(ActivityFailureTotalSchema),
  durations: ActivityDurationsSchema,
  ledger: ActivityLedgerBlockSchema,
}).superRefine((report, context) => {
  validateRange(report, context);
  const openStatusRuns = validateRunTotals(report, context);
  validateCompletion(report, context);
  validateWorkflowTotals(report, context, openStatusRuns);
  validateCategories(report, context);
  validateDays(report, context);
  validateWorkflowDays(report, context);
});
export type ActivityReportWire = z.infer<typeof ActivityReportWireSchema>;

export const ActivitySnapshotTokenSchema = z.string().regex(/^as1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u).max(4096);
export const ActivitySnapshotIdentitySchema = z.strictObject({
  from: z.iso.date(), to: z.iso.date(), generatedAt: IsoInstantSchema, expiresAt: IsoInstantSchema,
  sourceIdentity: FingerprintSchema, authorityGeneration: NonNegativeIntSchema, reportDigest: FingerprintSchema,
});
export const ActivityReportSelectionSchema = ActivityReportWireSchema.safeExtend({
  volume: ActivityVolumeSchema,
  snapshot: ActivitySnapshotIdentitySchema.safeExtend({token:ActivitySnapshotTokenSchema}),
}).superRefine((report, context) => {
  if (report.from !== report.snapshot.from || report.to !== report.snapshot.to || report.generatedAt !== report.snapshot.generatedAt)
    context.addIssue({code:"custom",message:"Activity report must belong to its exact snapshot"});
});
export type ActivityReportSelection = z.infer<typeof ActivityReportSelectionSchema>;

export const ActivityPopulationRangeSchema = z.strictObject({ from: z.iso.date(), to: z.iso.date() }).refine(range => range.from <= range.to);
export const ActivityPopulationRunSchema = z.strictObject({
  runId: RunIdSchema, workflowId: z.string().min(1), title: z.string().min(1), attempt: z.number().int().positive(),
  parentRunId: RunIdSchema.nullable(), shape: RowShapeSchema.exclude(["operation-member"]),
  day: z.iso.date(), status: QueueStatusSchema, terminal: z.boolean(), durationMs: z.number().nonnegative().nullable(),
  readback: z.boolean().nullable(), receiptResult: RunReceiptResultSchema.nullable(), warningCount: z.number().int().nonnegative().nullable(),
});
export const ActivitySuccessfulTimingSchema = z.strictObject({ workflowId: z.string().min(1), totalMs: z.number().nonnegative().nullable(), measured: z.number().int().nonnegative(), unmeasured: z.number().int().nonnegative() });
export const ActivityPopulationTokenSchema = z.string().regex(/^ap1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u).max(4096);
export const ActivityPopulationIdentitySchema = ActivitySnapshotIdentitySchema.extend({ reportToken: ActivitySnapshotTokenSchema, populationDigest: FingerprintSchema });
export const ActivityPopulationSelectionSchema = z.strictObject({
  report: ActivityReportSelectionSchema, population: z.array(ActivityPopulationRunSchema), successfulTiming: z.array(ActivitySuccessfulTimingSchema),
  snapshot: ActivityPopulationIdentitySchema.extend({ token: ActivityPopulationTokenSchema }),
}).superRefine((selection, context) => {
  const { token, ...reportIdentity } = selection.report.snapshot;
  if (token !== selection.snapshot.reportToken || Object.entries(reportIdentity).some(([key, value]) => selection.snapshot[key as keyof typeof reportIdentity] !== value))
    context.addIssue({ code: "custom", message: "Analytics population must belong to its exact report snapshot" });
  if (selection.population.length !== selection.report.totalRuns || new Set(selection.population.map(row => row.runId)).size !== selection.population.length)
    context.addIssue({ code: "custom", message: "Analytics population must contain every selected run exactly once" });
});
export const ActivityPopulationBrowseResultSchema = z.strictObject({
  identity: z.strictObject({ from: z.iso.date(), to: z.iso.date(), token: ActivityPopulationTokenSchema, browse: ActivityPopulationBrowseSchema, digest: FingerprintSchema }),
  total: z.number().int().nonnegative(), totalMatches: z.number().int().nonnegative(), start: z.number().int().nonnegative(),
  rows: z.array(ActivityPopulationRunSchema), run: ActivityPopulationRunSchema.nullable(),
});
export const ActivityPopulationSelectedRequestSchema = ActivityPopulationRangeSchema.safeExtend({
  snapshot: ActivityPopulationTokenSchema, browse: ActivityPopulationBrowseSchema.optional(),
});
export const ActivityPopulationSelectedReadSchema = z.strictObject({ selection: ActivityPopulationSelectionSchema, browse: ActivityPopulationBrowseResultSchema.nullable() });
export const ActivityPopulationExportSchema = z.strictObject({ selection: ActivityPopulationSelectionSchema, filename: z.string(), mediaType: z.literal("text/csv; charset=utf-8"), csv: z.string() });

export type ActivityPopulationRange = z.infer<typeof ActivityPopulationRangeSchema>;
export type ActivityPopulationRun = z.infer<typeof ActivityPopulationRunSchema>;
export type ActivityPopulationSelection = z.infer<typeof ActivityPopulationSelectionSchema>;
export type ActivityPopulationBrowse = z.infer<typeof ActivityPopulationBrowseSchema>;
export type ActivityPopulationBrowseResult = z.infer<typeof ActivityPopulationBrowseResultSchema>;
export type ActivityPopulationSelectedRead = z.infer<typeof ActivityPopulationSelectedReadSchema>;
export type ActivityPopulationExport = z.infer<typeof ActivityPopulationExportSchema>;
export type ActivitySuccessfulTiming = z.infer<typeof ActivitySuccessfulTimingSchema>;

export {
  ACTIVITY_SAMPLE_LIMIT, ActivityOutcomeSchema, ACTIVITY_MEDIAN_ABSENT_REASON,
  ActivityOutcomeSplitSchema, type ActivityOutcomeSplit, ActivityMedianDurationSchema,
  type ActivityMedianDuration, ActivityFailureStepSchema, type ActivityFailureStep,
  ActivityDayTotalSchema, type ActivityDayTotal, ActivityWorkflowRegistrationSchema,
  ActivityCompletionSchema, ActivityPeopleTotalSchema,
  type ActivityPeopleTotal, ActivityTypicalTimeSchema,
} from "./activity-totals.js";

export {
  ActivityWorkflowTotalSchema, type ActivityWorkflowTotal, ActivityCategoryTotalSchema,
  ActivityStatusTotalSchema, ActivityOutcomeTotalSchema, ActivityFailureTotalSchema,
  ActivityDurationsSchema,
} from "./activity-workflows.js";

export {
  ActivityAssistantUsageSchema, type ActivityAssistantUsage, ActivityVolumeGranularitySchema,
  ActivityTimeZoneSchema, ActivityVolumeSchema, type ActivityVolume,
} from "./activity-usage.js";

export type ActivityVolumeGranularity = z.infer<typeof ActivityVolumeGranularitySchema>;
export type ActivityCompletion = z.infer<typeof ActivityCompletionSchema>;
