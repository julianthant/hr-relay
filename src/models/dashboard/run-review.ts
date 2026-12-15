import { OcrReviewRevisionSchema, OcrApprovedSnapshotSchema, OcrReviewChangeSchema, OcrIdentityHoldSchema } from "../ocr/review.js";
import { OcrReviewCommandRequestSchema, GateCommandRequestSchema, CommandResultSchema } from "../../rules/commands/commands.js";
import { z } from "zod";
import { EvidenceRefSchema, FingerprintSchema, ProjectionCursorSchema, ReviewRecordIdSchema, RunIdSchema } from "../../rules/identity/ids.js";
import { RecordRevisionSchema, RowRevisionSchema } from "./primitives.js";
import { QueueStatusSchema } from "./projection.js";

const ReviewRecordWireSchema = z.strictObject({
  recordId: ReviewRecordIdSchema,
  runId: RunIdSchema,
  recordRevision: RecordRevisionSchema,
  label: z.string().min(1),
  state: z.enum(["pending", "accepted", "rejected", "failed"]),
  evidence: z.array(EvidenceRefSchema),
});
export const ReviewPageSchema = z.strictObject({
  runId: RunIdSchema,
  records: z.array(ReviewRecordWireSchema),
  ocr: z.strictObject({ revision: OcrReviewRevisionSchema, digest: FingerprintSchema,
    approvedSnapshots: z.array(OcrApprovedSnapshotSchema), invalidatedCorrections: z.array(OcrReviewChangeSchema).min(1).optional(),
    identityHolds: z.array(OcrIdentityHoldSchema),
    editing: z.discriminatedUnion("state", [
      z.strictObject({ state: z.literal("available"), runVersion: RowRevisionSchema }),
      z.strictObject({ state: z.literal("unavailable"), reason: z.enum(["approved", "run-busy", "retained-workflow"]) }),
    ]),
    approval: GateCommandRequestSchema.shape.target.optional(),
  }).optional(),
}).superRefine((page, context) => {
  if (page.records.some(({ runId }) => runId !== page.runId)) context.addIssue({ code: "custom", path: ["records"], message: "review record run identities must match page" });
  if (page.ocr !== undefined && page.ocr.revision.sourceRunId !== page.runId) context.addIssue({ code: "custom", message: "OCR review must belong to the requested run" });
}).superRefine((page, context) => {
  if (page.ocr?.approval !== undefined && (page.ocr.approval.runId !== page.runId || page.ocr.approval.gateId !== "approve-records"
    || page.ocr.editing?.state !== "available" || page.ocr.approval.expectedVersion.valueOf() !== page.ocr.editing.runVersion.valueOf())) {
    context.addIssue({ code: "custom", message: "OCR approval must match the editable run authority" });
  }
  if (page.ocr?.editing?.state === "available" && page.ocr.approvedSnapshots.length > 0) {
    context.addIssue({ code: "custom", message: "Approved OCR records are read-only" });
  }
  const ids = page.records.map(({ recordId }) => recordId);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path: ["records"], message: "review record ids must be unique" });
});

export type ReviewPage = z.infer<typeof ReviewPageSchema>;

export const OcrCommandResultWireSchema = z.union([
  z.strictObject({ state: z.literal("unavailable") }),
  z.strictObject({ state: z.literal("recorded"), request: z.union([OcrReviewCommandRequestSchema, GateCommandRequestSchema]), result: CommandResultSchema }),
]);

const PeopleMemberWireSchema = z.strictObject({
  runId: RunIdSchema,
  parentRunId: RunIdSchema,
  rowRevision: RowRevisionSchema,
  label: z.string().min(1),
  status: QueueStatusSchema,
});
export const PeoplePageSchema = z.strictObject({
  parentRunId: RunIdSchema,
  members: z.array(PeopleMemberWireSchema),
  total: z.number().int().nonnegative(),
  nextCursor: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: ProjectionCursorSchema }),
    z.strictObject({ state: z.literal("absent"), reason: z.literal("end-of-page") }),
  ]),
}).superRefine((page, context) => {
  if (page.members.some(({ parentRunId }) => parentRunId !== page.parentRunId)) context.addIssue({ code: "custom", path: ["members"], message: "member parent identities must match page" });
  const ids = page.members.map(({ runId }) => runId);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path: ["members"], message: "member run ids must be unique" });
  if (page.total < page.members.length) context.addIssue({ code: "custom", path: ["total"], message: "people total cannot be smaller than the page" });
});
