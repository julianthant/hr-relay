import { z } from "zod";
import { FingerprintSchema, GateIdSchema, LocalDateSchema, PositiveIntSchema, RunIdSchema, SERVICENOW_TICKET_PATTERN, WriteAttemptIdSchema, WriteIntentIdSchema } from "../../identity/ids.js";
import { CommandEnvelopeFields } from "./envelope.js";
import { BasicRunCommandKindSchema } from "../../../models/run/lifecycle-command.js";

export const RunVersionTargetSchema = z.strictObject({
  runId: RunIdSchema,
  expectedVersion: PositiveIntSchema,
});
export const SaveCheckEvidenceSchema = z.strictObject({
  runId: RunIdSchema, version: PositiveIntSchema, day: LocalDateSchema, resultDigest: FingerprintSchema,
});
const WriteRecheckTargetSchema = RunVersionTargetSchema.extend({
  writeIntentId: WriteIntentIdSchema, intentGeneration: PositiveIntSchema, writeAttemptId: WriteAttemptIdSchema, bindingProofDigest: FingerprintSchema,
});
const WriteRecheckPayloadSchema = z.strictObject({
  occurrenceKeyDigest: FingerprintSchema, transactionId: z.string().regex(/^T\d+$/u).optional(), assistantEvidence: SaveCheckEvidenceSchema.optional(),
  operatorConfirmedSaved: z.literal(true).optional(),
});
export const SavedWriteAnswerRequestSchema = z.strictObject({
  ...CommandEnvelopeFields,
  family: z.literal("run"),
  type: z.literal("answer-parked-write"),
  target: WriteRecheckTargetSchema,
  payload: WriteRecheckPayloadSchema.pick({ occurrenceKeyDigest: true, transactionId: true }).extend({
    choice: z.literal("saved"), ticketNumber: z.string().regex(SERVICENOW_TICKET_PATTERN).optional(),
  }),
});
export type SavedWriteAnswerRequest = z.infer<typeof SavedWriteAnswerRequestSchema>;

export const WorkbookRowChoiceTargetSchema = RunVersionTargetSchema.extend({ libraryId: z.string().min(1), operationId: z.string().min(1),
  receiptDigest: FingerprintSchema, workbookVersion: PositiveIntSchema });
export const WorkbookReferenceRowChoiceTargetSchema = RunVersionTargetSchema.extend({
  libraryId: z.string().min(1), typeId: z.string().min(1), referenceDigest: FingerprintSchema,
  key: z.string().min(1), workbookVersion: PositiveIntSchema, gateId: GateIdSchema,
});
export const RunCommandRequestSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("run"), type: z.literal("resolve-workbook-reference-row"),
    target: WorkbookReferenceRowChoiceTargetSchema,
    payload: z.strictObject({ sheetId: z.string().min(1), rowId: z.string().min(1),
      referenceDigest: FingerprintSchema.optional(), workbookVersion: PositiveIntSchema.optional() }) }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("run"), type: z.literal("resolve-workbook-row"),
    target: WorkbookRowChoiceTargetSchema,
    payload: z.strictObject({ sheetId: z.string().min(1), rowId: z.string().min(1) }) }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("run"), type: BasicRunCommandKindSchema, target: RunVersionTargetSchema }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("run"), type: z.literal("recover-run"), target: RunVersionTargetSchema }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("run"), type: z.literal("delete"), target: RunVersionTargetSchema }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("run"), type: z.literal("rename"), target: RunVersionTargetSchema, payload: z.strictObject({ displayName: z.string() }) }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("run"), type: z.literal("recheck-write"), target: WriteRecheckTargetSchema, payload: WriteRecheckPayloadSchema })
    .refine(({ source, target, payload }) => payload.assistantEvidence === undefined
      ? !source.startsWith("assistant")
      : source === "assistant" && payload.transactionId !== undefined && payload.assistantEvidence.runId !== target.runId),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("run"), type: z.literal("resolve-write-absent"), target: z.strictObject({ ...RunVersionTargetSchema.shape, writeIntentId: WriteIntentIdSchema, intentGeneration: PositiveIntSchema, writeAttemptId: WriteAttemptIdSchema, bindingProofDigest: FingerprintSchema }), payload: z.strictObject({ occurrenceKeyDigest: FingerprintSchema }) }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("run"), type: z.literal("fail-read-back"), target: z.strictObject({ ...RunVersionTargetSchema.shape, writeIntentId: WriteIntentIdSchema, intentGeneration: PositiveIntSchema, writeAttemptId: WriteAttemptIdSchema, bindingProofDigest: FingerprintSchema }), payload: z.strictObject({ occurrenceKeyDigest: FingerprintSchema }) }),
]);
