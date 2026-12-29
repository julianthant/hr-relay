import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { ActionDescriptorWireSchema } from "./actions.js";
import { DecisionAnswerWireSchema, RunDecisionWireSchema } from "./run-decision.js";
import { WorkbookRowChoiceTargetSchema, WorkbookReferenceRowChoiceTargetSchema } from "../../rules/commands/commands.js";
import { WorkbookOperationReceiptSchema, WorkbookCellValuesSchema } from "./workbooks.js";
import { z } from "zod";
import { FingerprintSchema, IsoInstantSchema, PositiveIntSchema, RunIdSchema } from "../../rules/identity/ids.js";
import { NativeRunEventWireSchema } from "./run-detail/timeline.js";
import { refineDecisionActions } from "./run-detail/decision-actions.js";
import { WorkbookRowResolutionReasonSchema } from "./workbook-vocabulary.js";

export const WorkbookReferenceRowCandidateWireSchema = z.strictObject({
  sheetId: z.string().min(1), rowId: z.string().min(1), label: z.string().min(1),
  referenceDigest: FingerprintSchema.optional(), workbookVersion: PositiveIntSchema.optional(),
  values: z.array(z.strictObject({ fieldId: WorkbookCellValuesSchema.keyType, value: WorkbookCellValuesSchema.valueType })).min(1),
}).refine(candidate => new Set(candidate.values.map(cell => cell.fieldId)).size === candidate.values.length,
  "reference candidate fields must be unique")
  .refine(candidate => (candidate.referenceDigest === undefined) === (candidate.workbookVersion === undefined),
    "a cross-source candidate names its captured reference and revision together");

export const RunWorkbookReferenceChoiceWireSchema = z.strictObject({
  native: NativeRunEventWireSchema,
  libraryId: z.string().min(1), typeId: z.string().min(1), referenceDigest: FingerprintSchema,
  key: z.string().min(1), reason: WorkbookRowResolutionReasonSchema,
  resolution: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("unavailable"), code: z.enum(["WORKBOOK_ROW_CHOICE_UNAVAILABLE", "WORKBOOK_ROSTER_CHANGED", "WORKBOOK_RUN_OUTDATED"]), candidates: z.tuple([]) }),
    z.strictObject({ state: z.literal("available"), target: WorkbookReferenceRowChoiceTargetSchema,
      action: ActionDescriptorWireSchema, candidates: z.array(WorkbookReferenceRowCandidateWireSchema).min(1), decision: RunDecisionWireSchema.optional() }),
    z.strictObject({ state: z.literal("resolved"), workbookVersion: z.number().int().positive(), resolvedAt: IsoInstantSchema,
      selected: WorkbookReferenceRowCandidateWireSchema, answer: DecisionAnswerWireSchema.optional() }),
  ]),
}).superRefine((choice, ctx) => {
  const resolution = choice.resolution;
  if (resolution.state !== "available") return;
  const { target, action, candidates } = resolution;
  refineDecisionActions(resolution.decision, [action], ctx, ["resolution", "decision"]);
  if (target.libraryId !== choice.libraryId || target.typeId !== choice.typeId || target.referenceDigest !== choice.referenceDigest
    || target.key !== choice.key || action.kind !== "command" || action.command !== "resolve-workbook-reference-row"
    || action.expectedVersion !== target.expectedVersion || action.referenceTarget === undefined
    || canonicalJsonStringify(action.referenceTarget) !== canonicalJsonStringify(target)
    || new Set(candidates.map(candidate => JSON.stringify([candidate.referenceDigest ?? choice.referenceDigest, candidate.sheetId, candidate.rowId]))).size !== candidates.length) {
    ctx.addIssue({ code: "custom", message: "reference choices must preserve exact captured reference, target and candidate membership" });
  }
});
export type RunWorkbookReferenceChoiceWire = z.infer<typeof RunWorkbookReferenceChoiceWireSchema>;

export const RunWorkbookWritesWireSchema = z.strictObject({ runId: RunIdSchema,
  referenceChoices: z.array(RunWorkbookReferenceChoiceWireSchema).optional(), operations: z.array(z.strictObject({
  receipt: WorkbookOperationReceiptSchema, native: NativeRunEventWireSchema,
  resolution: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("not-required") }),
    z.strictObject({ state: z.literal("resolved"), answer: DecisionAnswerWireSchema.optional() }),
    z.strictObject({ state: z.literal("unavailable"), code: z.literal("WORKBOOK_ROW_CHOICE_UNAVAILABLE") }),
    z.strictObject({ state: z.literal("available"), target: WorkbookRowChoiceTargetSchema, action: ActionDescriptorWireSchema,
      candidates: z.array(z.strictObject({ sheetId: z.string().min(1), rowId: z.string().min(1), label: z.string().min(1) })).min(1),
      decision: RunDecisionWireSchema.optional() }),
  ]),
})) }).superRefine((section, ctx) => {
  const references = section.referenceChoices ?? [];
  if (new Set(references.map(choice => JSON.stringify([choice.typeId, choice.key]))).size !== references.length
    || references.some(choice => choice.native.runId !== section.runId
      || choice.resolution.state === "available" && choice.resolution.target.runId !== section.runId
      || references.some(other => other.typeId === choice.typeId
        && (other.libraryId !== choice.libraryId || other.referenceDigest !== choice.referenceDigest)))) {
    ctx.addIssue({ code: "custom", message: "reference choices must preserve exact run and type membership" });
  }
}).superRefine((section, ctx) => {
  const ids = new Set<string>();
  for (const operation of section.operations) {
    const { receipt, native, resolution } = operation;
    const key = JSON.stringify([receipt.libraryId, receipt.operationId]);
    if (ids.has(key) || native.runId !== section.runId || (receipt.source.kind !== "run" && receipt.source.kind !== "run-reference") || receipt.source.runId !== section.runId) {
      ctx.addIssue({ code: "custom", message: "workbook writes must preserve exact run and operation membership" });
    }
    ids.add(key);
    if ((resolution.state === "not-required") !== (receipt.state !== "resolve-required")) {
      ctx.addIssue({ code: "custom", message: "workbook receipt and resolution states must agree" });
    }
    validateResolution(operation, section.runId, ctx);
  }
});
export type RunWorkbookWritesWire = z.infer<typeof RunWorkbookWritesWireSchema>;

function validateResolution(operation: RunWorkbookWritesWire["operations"][number], runId: string, ctx: z.RefinementCtx): void {
  const { receipt, resolution } = operation;
  if (resolution.state === "available" && (receipt.state !== "resolve-required" || resolution.target.runId !== runId
    || resolution.target.libraryId !== receipt.libraryId || resolution.target.operationId !== receipt.operationId
    || resolution.target.receiptDigest !== sha256Hex(canonicalJsonStringify(receipt))
    || resolution.action.kind !== "command" || resolution.action.command !== "resolve-workbook-row"
    || resolution.action.workbookTarget === undefined
    || canonicalJsonStringify(resolution.action.workbookTarget) !== canonicalJsonStringify(resolution.target))) {
    ctx.addIssue({ code: "custom", message: "workbook row choice must target its retained receipt" });
  }
  if (resolution.state === "available") refineDecisionActions(resolution.decision, [resolution.action], ctx, ["operations", "resolution", "decision"]);
}
