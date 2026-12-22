import { RunOutcomeSchema } from "../run/lifecycle-vocabulary.js";
import { z } from "zod";
import { ErrorCodeSchema, NodeIdSchema } from "../../rules/identity/ids.js";
import { WorkflowCodeSchema } from "../workflow/presentation.js";

export const ACTIVITY_SAMPLE_LIMIT = 5;
export const ACTIVITY_CLEAN_COMPLETION_LABEL = "Read back or operator-confirmed";

export const ActivityOutcomeSchema = z.enum([...RunOutcomeSchema.options, "partial"]);

export const ACTIVITY_MEDIAN_ABSENT_REASON = "no terminal run in range carries both a start and an end instant";

export const ActivityOutcomeSplitSchema = z.strictObject({
  done: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  attention: z.number().int().nonnegative(),
});
export type ActivityOutcomeSplit = z.infer<typeof ActivityOutcomeSplitSchema>;

export const ActivityMedianDurationSchema = z.strictObject({
  measuredRuns: z.number().int().nonnegative(),
  medianMs: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.number().int().nonnegative() }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
}).superRefine((timing, context) => {
  if ((timing.measuredRuns === 0) !== (timing.medianMs.state === "absent")) {
    context.addIssue({ code: "custom", path: ["medianMs"], message: "a median duration requires measured runs" });
  }
});
export type ActivityMedianDuration = z.infer<typeof ActivityMedianDurationSchema>;

export const ActivityFailureStepSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("known"),
    nodeId: NodeIdSchema,
    title: z.string().min(1),
    runs: z.number().int().positive(),
  }).superRefine((step, context) => {
    if (step.title === step.nodeId || ErrorCodeSchema.safeParse(step.title).success) {
      context.addIssue({ code: "custom", path: ["title"], message: "a failure step title is the readable step name, never its node id or an error code" });
    }
  }),
  z.strictObject({
    state: z.literal("unavailable"),
    reason: z.string().min(1),
    runs: z.number().int().positive(),
  }),
]);
export type ActivityFailureStep = z.infer<typeof ActivityFailureStepSchema>;

export const ActivityDayTotalSchema = z.strictObject({
  day: z.iso.date(),
  runs: z.number().int().nonnegative(),
  outcomes: ActivityOutcomeSplitSchema,
  typicalTime: ActivityMedianDurationSchema,
}).superRefine((day, context) => {
  const covered = day.outcomes.done + day.outcomes.failed + day.outcomes.attention;
  if (covered > day.runs) {
    context.addIssue({ code: "custom", path: ["outcomes"], message: `day ${day.day} outcome split covers ${String(covered)} runs but the day counts ${String(day.runs)}` });
  }
});
export type ActivityDayTotal = z.infer<typeof ActivityDayTotalSchema>;

export const CategoryIdSchema = z.string().regex(/^[a-z][a-z0-9-]*$/);

export const ActivityWorkflowRegistrationSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("registered"),
    label: z.string().min(1),
    code: WorkflowCodeSchema,
    categoryId: CategoryIdSchema,
  }),
  z.strictObject({ state: z.literal("unregistered"), reason: z.string().min(1) }),
]);

export const ActivityCompletionSchema = z.strictObject({
  readBack: z.number().int().nonnegative(),
  warnings: z.number().int().nonnegative(),
  warningsUnknown: z.number().int().nonnegative(),
});

export const ActivityPeopleTotalSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("present"),
    distinct: z.number().int().nonnegative(),
    evidenceRows: z.number().int().nonnegative(),
  }).superRefine((people, context) => {
    if (people.distinct > people.evidenceRows) {
      context.addIssue({
        code: "custom",
        path: ["distinct"],
        message: "distinct people cannot exceed the person-bearing rows with identity evidence",
      });
    }
    if ((people.evidenceRows === 0) !== (people.distinct === 0)) {
      context.addIssue({
        code: "custom",
        path: ["evidenceRows"],
        message: "zero identity-evidence rows and zero distinct people must describe the same present state",
      });
    }
  }),
  z.strictObject({
    state: z.literal("absent"),
    evidenceRows: z.number().int().nonnegative(),
    unavailableRows: z.number().int().nonnegative(),
    reason: z.string().min(1),
  }),
]);
export type ActivityPeopleTotal = z.infer<typeof ActivityPeopleTotalSchema>;

export const ActivityTypicalTimeSchema = z.strictObject({
  measure: z.literal("successful-root-run-mean"),
  measuredRuns: z.number().int().nonnegative(),
  unmeasuredRuns: z.number().int().nonnegative(),
  meanMs: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.number().nonnegative() }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
}).superRefine((timing, context) => {
  if ((timing.measuredRuns === 0) !== (timing.meanMs.state === "absent"))
    context.addIssue({ code: "custom", path: ["meanMs"], message: "a successful-root mean requires measured runs" });
});
