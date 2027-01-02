import { z } from "zod";
import { DISPLAY_STATUS_LABELS } from "./status-vocabulary.js";
import { BrowserSystemIdSchema, FingerprintSchema, IsoInstantSchema, ItemIdSchema, PositiveIntSchema, RunIdSchema, WorkflowIdSchema } from "../../rules/identity/ids.js";
import { WriteCompletionKindSchema } from "../write-safety/write-resolution.js";
import { CalendarMonthSchema } from "./calendar.js";

export const DAILY_RECORDS_PAGE_SIZE = 100;
export const DAILY_RECORDS_MAX_ROWS = 5_000;
export const DAILY_RECORDS_SEARCH_MAX = 200;
const DailyRecordOutcomeSchema = z.enum([
  "pending", "completed", "failed", "cancelled", "rejected", "preview", "observed-existing",
  "verified-submission", "verified-recovery", "checked-by-staff", "unknown",
]);
export const DAILY_RECORD_RESULT_LABELS: Readonly<Record<z.infer<typeof DailyRecordOutcomeSchema>, string>> = Object.freeze({
  pending: "Pending",
  completed: DISPLAY_STATUS_LABELS.verifiedDone,
  failed: DISPLAY_STATUS_LABELS.failed,
  cancelled: DISPLAY_STATUS_LABELS.cancelled,
  rejected: "Rejected",
  preview: "Preview",
  "observed-existing": "Already in the system",
  "verified-submission": "Submitted and confirmed",
  "verified-recovery": "Submitted, confirmed later",
  "checked-by-staff": "Checked by staff",
  unknown: "Not confirmed",
});
export const DAILY_RECORD_ACTION_LABELS = Object.freeze({
  receipt: "Receipt confirmed",
  "save-verify": "Saved and verified",
  "upload-verify": "Uploaded and verified",
} satisfies Record<z.infer<typeof WriteCompletionKindSchema>, string>);

export const DAILY_RECORDS_EXPORT_EMPTY = "No retained daily records match this selection";
export const DAILY_RECORDS_FUTURE = "Daily records are available through ";
export function refusedRecordsDay(message: string) {
  return message.startsWith(DAILY_RECORDS_FUTURE) ? DailyRecordsWireSchema.shape.today.safeParse(message.slice(DAILY_RECORDS_FUTURE.length)).data : undefined;
}
export function emergencyContactPageLabel(page: number | null | undefined) {
  return page == null ? null : `Emergency Contact · page ${String(page)}`;
}
const DailyRecordsSearchSchema = z.string().trim().min(1).max(DAILY_RECORDS_SEARCH_MAX);
const DailyRecordJobSchema = z.strictObject({ kind: z.enum(["position-number", "employment-record-number"]), number: z.string().regex(/^\d{1,16}$/u) });
const DailyRecordUnavailableReasonSchema = z.enum(["older-evidence-format", "identity-not-verified"]);

const dailyRecordsRangeMessage = "Select up to 31 consecutive days in order";
const orderedDailyRecordsRange = ({ from, to }: { from: string; to: string }) =>
  from <= to && Date.parse(to) - Date.parse(from) < 31 * 86_400_000;

const distinctDailyRecordsFilters = (selection: {
  workflow?: string; workflowIds?: string[]; outcome?: string; outcomes?: string[];
}) => (selection.workflow === undefined || selection.workflowIds === undefined)
  && (selection.outcome === undefined || selection.outcomes === undefined);
function canonicalDailyRecordsSort<T extends { sort?: string }>(selection: T): T {
  if (selection.sort === "time-desc") delete selection.sort;
  return selection;
}

export const DailyRecordsSelectionSchema = z.strictObject({
  from: z.iso.date(),
  to: z.iso.date(),
  workflow: WorkflowIdSchema.optional(),
  workflowIds: z.array(WorkflowIdSchema).min(2).refine(values => new Set(values).size === values.length,
    { message: "Select distinct workflows." }).overwrite(values => values.sort()).optional(),
  outcome: DailyRecordOutcomeSchema.optional(),
  outcomes: z.array(DailyRecordOutcomeSchema).min(2).max(DailyRecordOutcomeSchema.options.length)
    .refine(values => new Set(values).size === values.length, { message: "Select distinct results." }).overwrite(values => values.sort()).optional(),
  sort: z.enum(["person-asc", "person-desc", "workflow-asc", "workflow-desc", "result-asc", "result-desc", "time-asc", "time-desc"]).optional(),
}).refine(orderedDailyRecordsRange, { message: dailyRecordsRangeMessage })
  .refine(distinctDailyRecordsFilters, { message: "Use either one value or multiple values for each filter." })
  .overwrite(canonicalDailyRecordsSort);

export const DailyRecordsViewSchema = z.strictObject({
  month: CalendarMonthSchema,
  ...DailyRecordsSelectionSchema.shape,
}).refine(orderedDailyRecordsRange, { message: dailyRecordsRangeMessage })
  .refine(distinctDailyRecordsFilters, { message: "Use either one value or multiple values for each filter." })
  .overwrite(canonicalDailyRecordsSort)
  .refine(({ month, from }) => month === from.slice(0, 7), { path: ["month"], message: "Use the month of the first date." });

export const DailyRecordsQuerySchema = z.strictObject({
  month: CalendarMonthSchema,
  ...DailyRecordsSelectionSchema.shape,
  search: DailyRecordsSearchSchema.optional(),
  offset: z.number().int().nonnegative().optional(),
  selectionDigest: FingerprintSchema.optional(),
}).refine(orderedDailyRecordsRange, { message: dailyRecordsRangeMessage })
  .refine(distinctDailyRecordsFilters, { message: "Use either one value or multiple values for each filter." })
  .overwrite(canonicalDailyRecordsSort)
  .refine(({ offset, selectionDigest }) => !offset || selectionDigest !== undefined, {
    path: ["selectionDigest"], message: "Use the selection digest when reading another page.",
  });

export const DailyRecordsExportRequestSchema = z.strictObject({
  selection: z.strictObject({
    month: CalendarMonthSchema,
    ...DailyRecordsSelectionSchema.shape,
    workflow: WorkflowIdSchema,
    workflowIds: z.never().optional(),
    search: DailyRecordsSearchSchema.optional(),
    selectionDigest: FingerprintSchema,
  }).refine(distinctDailyRecordsFilters, { message: "Use either one result or multiple results." }).overwrite(canonicalDailyRecordsSort),
  scope: z.enum(["day", "range", "workbook"]),
  format: z.enum(["xlsx", "csv"]),
}).refine(({ selection }) => orderedDailyRecordsRange(selection), { path: ["selection"], message: dailyRecordsRangeMessage })
  .refine(({ scope, selection }) => scope !== "day" || selection.from === selection.to, {
    path: ["scope"], message: "A day export requires exactly one selected day.",
  });

export type DailyRecordsExportRequest = z.infer<typeof DailyRecordsExportRequestSchema>;

const RunLinkSchema = z.strictObject({
  runId: RunIdSchema,
  section: z.literal("logs"),
  partitionDay: z.iso.date().optional(),
});

export const DailyRecordSchema = z.strictObject({
  id: z.string().min(1),
  workflowId: WorkflowIdSchema,
  day: z.iso.date(),
  runId: RunIdSchema,
  parentRunId: RunIdSchema.nullable(),
  retryOfRunId: RunIdSchema.optional(),
  itemId: ItemIdSchema,
  attempt: PositiveIntSchema,
  person: z.strictObject({ key: FingerprintSchema, label: z.string().min(1).max(160).nullable() }).nullable(),
  identityRestricted: z.literal(true).optional(),
  unavailableReason: DailyRecordUnavailableReasonSchema.optional(),
  job: DailyRecordJobSchema.nullable(),
  document: z.string().regex(/^Emergency Contact · page [1-9]\d{0,15}$/u).nullable(),
  outcome: DailyRecordOutcomeSchema,
  action: z.strictObject({ system: BrowserSystemIdSchema, completion: WriteCompletionKindSchema, at: IsoInstantSchema, staffCheck: z.string().min(1).optional() }).nullable(),
  queuedAt: IsoInstantSchema,
  finishedAt: IsoInstantSchema.nullable(),
  link: RunLinkSchema,
});

const DailyRecordsExportRowSchema = DailyRecordSchema.pick({
  day: true, outcome: true, attempt: true, action: true, queuedAt: true, finishedAt: true,
}).extend({
  workflowLabel: z.string().min(1),
  employee: DailyRecordSchema.shape.person.unwrap().shape.label,
  identity: z.enum(["identified", "label unavailable", "unidentified", "restricted", "older evidence format", "identity not verified"]),
  job: DailyRecordSchema.shape.job,
  document: DailyRecordSchema.shape.document,
});

export const DailyRecordsExportRowsSchema = z.array(DailyRecordsExportRowSchema).max(DAILY_RECORDS_MAX_ROWS);
export type DailyRecordsExportRow = z.infer<typeof DailyRecordsExportRowSchema>;

export const DailyRecordsWireSchema = z.strictObject({
  schemaVersion: z.literal(1),
  today: z.iso.date(),
  month: CalendarMonthSchema,
  coverage: z.strictObject({ firstDay: z.iso.date().nullable(), lastDay: z.iso.date().nullable() }),
  workflows: z.array(z.strictObject({
    workflowId: WorkflowIdSchema,
    label: z.string().min(1),
    days: z.array(z.strictObject({ day: z.iso.date(), records: PositiveIntSchema })).max(31),
  })),
  selection: DailyRecordsSelectionSchema,
  selectionDigest: FingerprintSchema,
  totals: z.strictObject({
    records: z.number().int().nonnegative(),
    distinctPeople: z.number().int().nonnegative(),
    identified: z.number().int().nonnegative(),
    unidentified: z.number().int().nonnegative(),
    restricted: z.number().int().nonnegative(),
    olderFormat: z.number().int().nonnegative(),
    notVerified: z.number().int().nonnegative(),
  }),
  offset: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
  rows: z.array(DailyRecordSchema).max(DAILY_RECORDS_PAGE_SIZE),
});

export type DailyRecordsQuery = z.infer<typeof DailyRecordsQuerySchema>;
export type DailyRecord = z.infer<typeof DailyRecordSchema>;
export type DailyRecordsWire = z.infer<typeof DailyRecordsWireSchema>;

export function matchesDailyRecordFilters({ workflowId, outcome }: Pick<DailyRecord, "workflowId" | "outcome">,
  filters: Pick<DailyRecordsQuery, "workflow" | "workflowIds" | "outcome" | "outcomes">): boolean {
  return (filters.workflow === undefined || workflowId === filters.workflow)
    && (filters.workflowIds === undefined || filters.workflowIds.includes(workflowId))
    && (filters.outcome === undefined || outcome === filters.outcome)
    && (filters.outcomes === undefined || filters.outcomes.includes(outcome));
}

export function recordIdentityLabel({ person, identityRestricted, unavailableReason }: Pick<DailyRecord, "person" | "identityRestricted" | "unavailableReason">): string {
  if (identityRestricted) return "Identity restricted";
  if (unavailableReason === "older-evidence-format") return "Not identified, older evidence";
  if (unavailableReason === "identity-not-verified") return "Identity not verified";
  return person === null ? "Unidentified" : person.label ?? "Identified, name unavailable";
}
