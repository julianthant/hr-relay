import { z } from "zod";
import { CommandIdSchema, NonNegativeIntSchema, PositiveIntSchema, RunIdSchema } from "../../rules/identity/ids.js";

const ResumeVersionChangeSchema = z.strictObject({ runId: RunIdSchema, before: NonNegativeIntSchema, after: PositiveIntSchema })
  .refine(change => change.after > change.before, "a resumed run's version advances");

export const ResumeCommandResultWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("unavailable") }),
  z.strictObject({
    state: z.literal("recorded"),
    commandId: CommandIdSchema,
    target: z.strictObject({ runId: RunIdSchema, expectedVersion: PositiveIntSchema }),
    changes: z.array(ResumeVersionChangeSchema),
  }).superRefine((record, context) => {
    if (new Set(record.changes.map(change => change.runId)).size !== record.changes.length) {
      context.addIssue({ code: "custom", path: ["changes"], message: "a resume records each run once" });
    }
    const expectedVersion: number = record.target.expectedVersion;
    if (record.changes.find(change => change.runId === record.target.runId)?.before !== expectedVersion) {
      context.addIssue({ code: "custom", path: ["changes"], message: "a resume changes its selected run from the expected version" });
    }
  }),
]);
export type ResumeCommandResultWire = z.infer<typeof ResumeCommandResultWireSchema>;
