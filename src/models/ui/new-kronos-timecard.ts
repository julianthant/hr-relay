import { CompensationTimecardDriverSchema } from "./new-kronos-compensation.js";
import { z } from "zod";
import { PayRuleDriverSchema } from "./new-kronos-pay-rule.js";
import {
  EidSchema,
  IsoInstantSchema,
  ElementIdSchema,
  ObservationIdSchema,
  PageStateIdSchema,
  ScreenIdSchema,
} from "../../rules/identity/ids.js";
import { TimecardDateSchema, TimecardPayCodeDaySchema } from "../../rules/kronos/separation-timecard.js";
export const NewKronosSearchPanelContextSchema = z.enum(["portal-frame", "top-level"]);
export const NEW_KRONOS_EMPLOYEE_SEARCH_SCREEN = ScreenIdSchema.parse("new-kronos.employee-search");
export const NEW_KRONOS_TIMECARD_SCREEN = ScreenIdSchema.parse("new-kronos.timecard");

export const NEW_KRONOS_SEARCH_OPEN_BUTTON = ElementIdSchema.parse(
  "new-kronos.employee-search.open-button",
);
export const NEW_KRONOS_SEARCH_QUERY_FIELD = ElementIdSchema.parse(
  "new-kronos.employee-search.query-field",
);
export const NEW_KRONOS_SEARCH_SUBMIT_BUTTON = ElementIdSchema.parse(
  "new-kronos.employee-search.submit-button",
);
export const NEW_KRONOS_SEARCH_NO_RESULTS_TEXT = ElementIdSchema.parse(
  "new-kronos.employee-search.no-results-text",
);
export const NEW_KRONOS_SEARCH_RESULT_SLAT = ElementIdSchema.parse(
  "new-kronos.employee-search.result-slat",
);
export const NEW_KRONOS_SEARCH_RESULT_CHECKBOX = ElementIdSchema.parse(
  "new-kronos.employee-search.result-select-checkbox",
);
export const NEW_KRONOS_SEARCH_CLOSE_BUTTON = ElementIdSchema.parse(
  "new-kronos.employee-search.close-button",
);
export const NEW_KRONOS_SEARCH_GO_TO_BUTTON = ElementIdSchema.parse(
  "new-kronos.employee-search.go-to-button",
);
export const NEW_KRONOS_SEARCH_GO_TO_TIMECARD_OPTION = ElementIdSchema.parse(
  "new-kronos.employee-search.go-to-timecard-option",
);

export const NEW_KRONOS_TIMECARD_EMPLOYEE_ID = ElementIdSchema.parse(
  "new-kronos.timecard.employee-id",
);
export const NEW_KRONOS_TIMECARD_PERIOD_TRIGGER = ElementIdSchema.parse(
  "new-kronos.timecard.period-trigger-button",
);
export const NEW_KRONOS_TIMECARD_PERIOD_LABEL = ElementIdSchema.parse(
  "new-kronos.timecard.period-label",
);
export const NEW_KRONOS_TIMECARD_SELECT_RANGE_BUTTON = ElementIdSchema.parse(
  "new-kronos.timecard.select-range-button",
);
export const NEW_KRONOS_TIMECARD_RANGE_START_FIELD = ElementIdSchema.parse(
  "new-kronos.timecard.range-start-field",
);
export const NEW_KRONOS_TIMECARD_RANGE_END_FIELD = ElementIdSchema.parse(
  "new-kronos.timecard.range-end-field",
);
export const NEW_KRONOS_TIMECARD_RANGE_APPLY_BUTTON = ElementIdSchema.parse(
  "new-kronos.timecard.range-apply-button",
);

export const NEW_KRONOS_SEARCH_RESULTS_READY = PageStateIdSchema.parse(
  "new-kronos.employee-search.results-ready",
);
export const NEW_KRONOS_SEARCH_NO_RESULTS = PageStateIdSchema.parse(
  "new-kronos.employee-search.no-results",
);
export const NEW_KRONOS_TIMECARD_READY = PageStateIdSchema.parse("new-kronos.timecard.ready");
export const NEW_KRONOS_TIMECARD_RANGE_APPLIED = PageStateIdSchema.parse(
  "new-kronos.timecard.range-applied",
);

export const NEW_KRONOS_TIMECARD_DISPLAYED_EID = ObservationIdSchema.parse(
  "new-kronos.timecard.displayed-eid",
);

export const NEW_KRONOS_SEARCH_QUERY_LABEL = "Search by Employee Name or ID";
export const NEW_KRONOS_NO_RESULTS_SENTINEL = "There are no items to display.";

export const NewKronosSearchCandidateSchema = z.strictObject({
  displayName: z.string().min(1),
  employeeId: z.string().regex(/^\d{6,10}$/u, "Kronos employee id must be 6-10 digits"),
});
export type NewKronosSearchCandidate = z.infer<typeof NewKronosSearchCandidateSchema>;

export const NewKronosSearchReadSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("resolved"),
    query: z.string().min(1),
    totalCount: z.number().int().nonnegative(),
    candidates: z.array(NewKronosSearchCandidateSchema).min(1),
    matched: NewKronosSearchCandidateSchema,
    selectedCount: z.number().int().positive(),
    panelContext: NewKronosSearchPanelContextSchema,
    observedAt: IsoInstantSchema,
  }),
  z.strictObject({
    state: z.literal("no-match"),
    query: z.string().min(1),
    totalCount: z.number().int().positive(),
    candidates: z.array(NewKronosSearchCandidateSchema).min(1),
    panelContext: NewKronosSearchPanelContextSchema,
    observedAt: IsoInstantSchema,
  }),
  z.strictObject({
    state: z.literal("no-results"),
    query: z.string().min(1),
    sentinel: z.literal(NEW_KRONOS_NO_RESULTS_SENTINEL),
    panelContext: NewKronosSearchPanelContextSchema,
    observedAt: IsoInstantSchema,
  }),
  z.strictObject({
    state: z.literal("no-signal"),
    query: z.string().min(1),
    reason: z.string().min(1),
    waitedMs: z.number().int().nonnegative(),
    observedAt: IsoInstantSchema,
  }),
]);
export type NewKronosSearchRead = z.infer<typeof NewKronosSearchReadSchema>;

export const NewKronosTimecardSubjectSchema = z.strictObject({
  observationId: z.literal(NEW_KRONOS_TIMECARD_DISPLAYED_EID),
  expectedEid: EidSchema,
  observedEmployeeId: z.string().min(1),
  observedDisplayName: z.string().min(1),
  matches: z.boolean(),
});
export type NewKronosTimecardSubject = z.infer<typeof NewKronosTimecardSubjectSchema>;

export const NewKronosAppliedRangeSchema = z.strictObject({
  requestedStart: TimecardDateSchema,
  requestedEnd: TimecardDateSchema,
  observedLabel: z.string().min(1),
  observedStart: TimecardDateSchema,
  observedEnd: TimecardDateSchema,
  applied: z.literal(true),
});
export type NewKronosAppliedRange = z.infer<typeof NewKronosAppliedRangeSchema>;

export const NewKronosTimecardGridSchema = z.strictObject({
  columnHeaders: z.array(z.string().min(1)).min(1),
  scrollSteps: z.number().int().nonnegative(),
  daysCovered: z.number().int().positive(),
  populatedRows: z.number().int().nonnegative(),
  lastPunchDate: TimecardDateSchema.nullable(),
  inPunchDates: z.array(TimecardDateSchema).optional(),
  punchDates: z.array(TimecardDateSchema),
  sickDates: z.array(TimecardDateSchema),
  holidayDates: z.array(TimecardDateSchema),
  payCodeDays: z.array(TimecardPayCodeDaySchema),
  unclassifiedPayCodes: z.array(z.string().min(1)),
});
export type NewKronosTimecardGrid = z.infer<typeof NewKronosTimecardGridSchema>;

export const NewKronosTimecardReadSchema = z.strictObject({
  subject: NewKronosTimecardSubjectSchema,
  range: NewKronosAppliedRangeSchema,
  grid: NewKronosTimecardGridSchema,
  observedAt: IsoInstantSchema,
});
export type NewKronosTimecardRead = z.infer<typeof NewKronosTimecardReadSchema>;

const SearchEmployeeOperationSchema = z.custom<(
  input: Readonly<{ employeeId: string; searchTimeoutMs: number }>,
) => Promise<NewKronosSearchRead>>((value) => typeof value === "function");

const ReadSeparationTimecardOperationSchema = z.custom<(
  input: Readonly<{ employeeId: string; rangeStart: string; rangeEnd: string }>,
) => Promise<NewKronosTimecardRead>>((value) => typeof value === "function");

export const NewKronosTimecardDriverSchema = z.strictObject({
  ...CompensationTimecardDriverSchema.shape,
  system: z.literal("new-kronos"),
  ...PayRuleDriverSchema.shape,
  searchEmployee: SearchEmployeeOperationSchema,
  readSeparationTimecard: ReadSeparationTimecardOperationSchema,
});
export type NewKronosTimecardDriver = z.infer<typeof NewKronosTimecardDriverSchema>;
