import { z } from "zod";
import { AssistantCommandAttributionSchema, SaveCheckEvidenceSchema, StartCommandRequestSchema } from "../../../rules/commands/commands.js";
import { CommandIdSchema, FingerprintSchema, IsoInstantSchema, PositiveIntSchema, RunIdSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { ErrorCatalogCodeSchema } from "../../failures/error-catalog.js";
import { OcrFormTypeSchema } from "../../ocr/form-registry.js";
import { StartPlanRequestSchema, StartPlanWireSchema } from "../start-plan.js";
import { AssistantAcceptedTurnSchema, AssistantApprovalModeSchema } from "./edits.js";
import { ReplyTextSchema } from "./reply-parts.js";
import { ReplyLabelSchema } from "./vocabulary.js";

import { AssistantRunActionSchema } from "../../run/lifecycle-command.js";

export const ASSISTANT_START_ROWS_MAX = 20;
const AssistantRowDisplaySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("person"), name: z.string().min(1).max(160).optional(), employeeId: z.string().regex(/^\d{8}$/u).optional() }),
  z.strictObject({ kind: z.literal("document"), documentNumber: z.string().min(1).max(40) }),
  z.strictObject({ kind: z.literal("file"), fileName: z.string().min(1).max(255), formType: OcrFormTypeSchema }),
  z.strictObject({ kind: z.literal("request") }),
]);
const AssistantPlannedRowSchema = z.strictObject({ title: z.string().min(1), subtitle: z.string().min(1).optional(), display: AssistantRowDisplaySchema })
  .refine(row => row.display.kind !== "person" || row.display.name !== undefined || row.display.employeeId !== undefined, "a person row shows a name or an EID");

export type AssistantToolTier = "read" | "session" | "write-local" | "leaves-machine";

export const AssistantSessionClaimSchema = z.strictObject({
  actionId: z.uuid(), acceptedTurn: AssistantAcceptedTurnSchema, approvalMode: AssistantApprovalModeSchema, dryRun: z.boolean(),
  contractFingerprint: FingerprintSchema, requestDigest: FingerprintSchema, command: StartCommandRequestSchema, claimedAt: IsoInstantSchema,
}).refine(claim => claim.command.source === "assistant" && (claim.approvalMode === "full-access" || !claim.dryRun)
  && Date.parse(claim.claimedAt) >= Date.parse(claim.acceptedTurn.acceptedAt) && Date.parse(claim.command.requestedAt) >= Date.parse(claim.acceptedTurn.acceptedAt));
export type AssistantSessionClaim = z.infer<typeof AssistantSessionClaimSchema>;
export const AssistantSessionOutcomeSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("claimed") }),
  z.strictObject({ state: z.literal("started"), runIds: z.array(RunIdSchema).min(1).max(ASSISTANT_START_ROWS_MAX) }),
  z.strictObject({ state: z.literal("refused"), code: ErrorCatalogCodeSchema }),
  z.strictObject({ state: z.literal("unknown") }),
]);
export type AssistantSessionOutcome = z.infer<typeof AssistantSessionOutcomeSchema>;
const AdmittedDuplicateRunIdsSchema = z.array(RunIdSchema).refine(ids => new Set(ids).size === ids.length).optional();
const AdmittedDuplicatesSchema = z.array(z.strictObject({ runId: RunIdSchema, status: z.enum(["filed", "operator-confirmed", "completed", "waiting", "queued", "running"]) }))
  .refine(runs => new Set(runs.map(run => run.runId)).size === runs.length).optional();
const DuplicateReviewFields = { admittedDuplicateRunIds: AdmittedDuplicateRunIdsSchema, admittedDuplicates: AdmittedDuplicatesSchema };
const RunActionFields = { kind: z.literal("run-action"), runId: RunIdSchema, expectedVersion: PositiveIntSchema };
export const AssistantProposalOperationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("workflow-start"), workflowId: WorkflowIdSchema, submission: JsonValueSchema, reviewed: FingerprintSchema,
    attachmentId: z.uuid().optional(), ...DuplicateReviewFields }),
  z.strictObject({ kind: z.literal("rerun"), runId: RunIdSchema, expectedVersion: PositiveIntSchema, selectedStepKeys: StartPlanRequestSchema.shape.selectedStepKeys.unwrap(),
    reviewed: FingerprintSchema, ...DuplicateReviewFields }),
  z.discriminatedUnion("action", [
    z.strictObject({ ...RunActionFields, action: AssistantRunActionSchema }),
    z.strictObject({ ...RunActionFields, action: z.literal("recheck-write"), check: SaveCheckEvidenceSchema, reviewed: FingerprintSchema }),
  ]),
]);
const AssistantProposalRowSchema = AssistantPlannedRowSchema.safeExtend({ id: z.uuid(), ordinal: PositiveIntSchema, operation: AssistantProposalOperationSchema });
export type AssistantProposalRow = z.infer<typeof AssistantProposalRowSchema>;
const AssistantProposalOptionsSchema = z.strictObject({
  browserMode: StartPlanRequestSchema.shape.browserMode,
  captureBrowserScreenshots: StartPlanRequestSchema.shape.captureBrowserScreenshots,
  priority: StartPlanWireSchema.shape.priority,
});
export type AssistantProposalOptions = z.infer<typeof AssistantProposalOptionsSchema>;
export const AssistantProposalFactSchema = z.strictObject({
  label: z.string().min(1).max(40), value: ReplyTextSchema, line: ReplyTextSchema, saves: z.literal(true).optional(),
});
export type AssistantProposalFact = z.infer<typeof AssistantProposalFactSchema>;
export const AssistantProposalStepSchema = z.strictObject({
  label: ReplyLabelSchema, dryRun: z.boolean(), facts: z.array(AssistantProposalFactSchema).min(1).max(8).optional(),
});
export type AssistantProposalStep = z.infer<typeof AssistantProposalStepSchema>;
const AssistantProposalShape = z.strictObject({
  id: z.uuid(), profileId: z.uuid(), conversationId: z.uuid(), revision: PositiveIntSchema, renderedMessageId: z.uuid(), renderedDigest: FingerprintSchema,
  sourceMessageId: z.uuid(), ...AssistantProposalStepSchema.shape, options: AssistantProposalOptionsSchema.nullable(), createdAt: IsoInstantSchema,
  rows: z.array(AssistantProposalRowSchema).min(1).max(5 * ASSISTANT_START_ROWS_MAX),
  chainSteps: z.array(z.strictObject({
    stepId: z.uuid(), ...AssistantProposalStepSchema.shape, options: AssistantProposalOptionsSchema.nullable(),
    rowIds: z.array(z.uuid()).min(1).max(ASSISTANT_START_ROWS_MAX),
  })).min(1).max(5).optional(),
});
export function assistantProposalDigest(snapshot: Omit<z.input<typeof AssistantProposalShape>, "renderedDigest"> & { renderedDigest?: string }): string {
  const { renderedDigest: _digest, ...rendered } = snapshot;
  return sha256Hex(canonicalJsonStringify(JsonValueSchema.parse(rendered)));
}
export const AssistantProposalSnapshotSchema = AssistantProposalShape.refine(snapshot => {
  const { rows, chainSteps } = snapshot;
  if (!rows.every((row, index) => row.ordinal === index + 1) || new Set(rows.map(row => row.id)).size !== rows.length
    || snapshot.renderedDigest !== assistantProposalDigest(snapshot)) return false;
  const valid = (group: readonly AssistantProposalRow[], options: AssistantProposalOptions | null) =>
    group.length > 0 && group.every(row => row.operation.kind === group[0]?.operation.kind)
      && (options === null) === (group[0]?.operation.kind === "run-action");
  if (chainSteps === undefined) return rows.length <= ASSISTANT_START_ROWS_MAX && valid(rows, snapshot.options);
  const covered = chainSteps.flatMap(step => step.rowIds);
  return snapshot.options === null && !snapshot.dryRun && snapshot.facts === undefined && new Set(chainSteps.map(step => step.stepId)).size === chainSteps.length
    && covered.length === rows.length && covered.every((id, index) => rows[index]?.id === id)
    && chainSteps.every(step => valid(rows.filter(row => step.rowIds.includes(row.id)), step.options));
}, "assistant-proposal-snapshot-invalid");
export type AssistantProposalSnapshot = z.infer<typeof AssistantProposalSnapshotSchema>;
export const AssistantRowResultSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("not-started") }),
  z.strictObject({ state: z.literal("claimed"), commandId: CommandIdSchema }),
  z.strictObject({ state: z.literal("applied"), commandId: CommandIdSchema, runIds: z.array(RunIdSchema).max(ASSISTANT_START_ROWS_MAX) }),
  z.strictObject({ state: z.literal("refused"), code: ErrorCatalogCodeSchema, commandId: CommandIdSchema.nullable() }),
  z.strictObject({ state: z.literal("unknown"), commandId: CommandIdSchema }),
]);
export const AssistantProposalStateSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("open") }),
  z.strictObject({ state: z.literal("answered"), answerMessageId: z.uuid() }),
  z.strictObject({ state: z.literal("superseded") }),
]);
export const AssistantProposalRecordSchema = z.strictObject({ snapshot: AssistantProposalSnapshotSchema, lifecycle: AssistantProposalStateSchema,
  rows: z.array(z.strictObject({ rowId: z.uuid(), result: AssistantRowResultSchema })).min(1).max(5 * ASSISTANT_START_ROWS_MAX) });
export type AssistantProposalRecord = z.infer<typeof AssistantProposalRecordSchema>;
export function assistantSessionAttribution(claim: AssistantSessionClaim): z.infer<typeof AssistantCommandAttributionSchema> {
  const { acceptedTurn: turn } = AssistantSessionClaimSchema.parse(claim);
  return AssistantCommandAttributionSchema.parse({ kind: "assistant", requestedBy: claim.command.requestedBy, profileId: turn.profileId,
    conversationId: turn.conversationId, acceptedMessageId: turn.messageId, binding: { kind: "session", actionId: claim.actionId } });
}
