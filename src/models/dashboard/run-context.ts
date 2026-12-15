import { RunEvidenceReceiptSchema } from "../trust/evidence.js";
import { z } from "zod";
import { BrowserSystemIdSchema, FingerprintSchema, IsoInstantSchema, NodeIdSchema, PositiveIntSchema, RunIdSchema } from "../../rules/identity/ids.js";
import { TimelineCategoryKeySchema } from "../workflow/presentation.js";
import { ObservedLogRowWireSchema } from "./run-detail/logs.js";
import { TypedValueMarkSchema } from "./run-detail/timeline.js";
import { ObservedDataDirectionSchema } from "../workflow/operation-action-identity.js";
import { ContractFieldPathSchema, FreshnessOverridePolicySchema, FactProvenanceSourceSchema } from "../task/contract-vocabulary.js";

export const ReceiptSectionSchema = RunEvidenceReceiptSchema;

export const ContextSectionSchema = z.strictObject({
  runId: RunIdSchema,
  entries: z.array(z.strictObject({ label: z.string().min(1), valueRedacted: z.string().min(1) })),
});

const ContextDataCoordinateSchema = z.strictObject({ nodeId: NodeIdSchema, fieldPath: ContractFieldPathSchema });
const ContextDataCheckpointSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("present"),
    runId: RunIdSchema,
    attempt: PositiveIntSchema,
    claimGeneration: PositiveIntSchema.optional(),
    descriptorVersion: PositiveIntSchema,
    contractFingerprint: FingerprintSchema,
    schemaHash: FingerprintSchema,
    writtenAt: IsoInstantSchema,
  }),
  z.strictObject({ state: z.literal("absent"), reason: z.enum(["no-checkpoint-for-run", "field-not-recorded"]) }),
  z.strictObject({
    state: z.literal("malformed"),
    reason: z.enum(["checkpoint-identity-mismatch", "descriptor-mismatch", "output-schema-mismatch"]),
  }),
]);

const ContextDataOriginSchema = z.strictObject({
  nodeId: NodeIdSchema,
  step: z.string().min(1),
  dir: ObservedDataDirectionSchema,
  system: BrowserSystemIdSchema.optional(),
});

const ContextDataFreshnessSchema = z.strictObject({
  maxAge: z.union([z.number().int().nonnegative(), z.literal("unbounded")]),
  override: FreshnessOverridePolicySchema,
  feeds: z.array(z.strictObject({ nodeId: NodeIdSchema, label: z.string().min(1) })),
});

export const ContextDataSectionSchema = z.strictObject({
  runId: RunIdSchema,
  state: z.enum(["available", "archived", "deleted", "unavailable"]),
  reason: z.enum(["descriptor-unavailable", "descriptor-mismatch", "checkpoint-reader-unavailable"]).optional(),
  entries: z.array(z.strictObject({
    label: z.string().min(1),
    valueRedacted: z.string().min(1),
    coordinate: ContextDataCoordinateSchema,
    checkpoint: ContextDataCheckpointSchema,
    valueState: z.enum(["present", "absent", "redacted", "malformed"]),
    observedAt: IsoInstantSchema.optional(),
    source: FactProvenanceSourceSchema.optional(),
    correctedAt: IsoInstantSchema.optional(),
    assertedStep: TimelineCategoryKeySchema.optional(),
    typedMark: TypedValueMarkSchema.optional(),
    origin: ContextDataOriginSchema.optional(),
    freshness: ContextDataFreshnessSchema.optional(),
  })),
  observations: z.array(ObservedLogRowWireSchema).optional(),
}).superRefine((payload, context) => {
  if ((payload.state === "deleted" || payload.state === "unavailable") && payload.entries.length > 0) {
    context.addIssue({ code: "custom", path: ["entries"], message: "deleted or unavailable context data cannot claim checkpoint values" });
  }
  if (payload.state === "deleted" && payload.observations !== undefined && payload.observations.length > 0) {
    context.addIssue({ code: "custom", path: ["observations"], message: "deleted context data cannot claim retained observations" });
  }
  if (payload.state === "unavailable" && payload.reason === undefined) {
    context.addIssue({ code: "custom", path: ["reason"], message: "unavailable context data names why it cannot be read" });
  }
  if (payload.state !== "unavailable" && payload.reason !== undefined) {
    context.addIssue({ code: "custom", path: ["reason"], message: "only unavailable context data carries a reason" });
  }
  payload.entries.forEach((entry, index) => {
    if (entry.checkpoint.state === "malformed" && entry.valueState !== "malformed") {
      context.addIssue({ code: "custom", path: ["entries", index, "valueState"], message: "malformed checkpoint values stay unprojected" });
    }
    if (entry.checkpoint.state === "absent" && entry.valueState !== "absent") {
      context.addIssue({ code: "custom", path: ["entries", index, "valueState"], message: "a missing checkpoint cannot provide a value" });
    }
    if (entry.checkpoint.state === "present" && entry.checkpoint.runId !== payload.runId) {
      context.addIssue({ code: "custom", path: ["entries", index, "checkpoint", "runId"], message: "checkpoint belongs to another source run" });
    }
    validateOrigin(entry, index, context);
  });
});

function validateOrigin(entry: z.infer<typeof ContextDataSectionSchema>["entries"][number], index: number, context: z.RefinementCtx): void {
  if (entry.assertedStep !== undefined && (entry.source === "live" || entry.source === "derived")) {
    context.addIssue({
      code: "custom",
      path: [index, "assertedStep"],
      message: `an asserted value is operator-sourced; a ${entry.source} leaf never names an omitted step`,
    });
  }
  if (entry.source === "operator" && entry.correctedAt === undefined && entry.assertedStep === undefined) {
    context.addIssue({
      code: "custom",
      path: [index, "assertedStep"],
      message: "an operator-sourced value is either a correction or an assertion; without `correctedAt` it must name the omitted step it was asserted for",
    });
  }
  if (entry.typedMark !== undefined && entry.assertedStep === undefined) {
    context.addIssue({ code: "custom", path: [index, "typedMark"], message: "only a value asserted for a typed step carries a typed mark" });
  }
  if (entry.freshness !== undefined && entry.origin === undefined) {
    context.addIssue({
      code: "custom",
      path: [index, "freshness"],
      message: "a freshness bound is the producing step's declaration; it cannot be served without an origin",
    });
  }
}
