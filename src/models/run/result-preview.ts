import { DRY_RUN_TRANSACTION_NUMBER, DryRunCoverageSchema, DryRunStepSchema, PublicationPreviewStepSchema } from "../workflow/dry-run.js";
import { TransactionDryRunPreviewSchema } from "../../rules/write-safety/write-safety-primitives.js";
import { z } from "zod";
import { FingerprintSchema, NodeIdSchema } from "../../rules/identity/ids.js";
import { deriveSchemaHash } from "../validation/schema-bound-value.js";

import type { RunPreviewResult, RunResultRecord } from "./result.js";

export const RunDryRunPreviewResultSchema = z.strictObject({
  kind: z.literal("dry-run-preview"),
  externalCommit: z.literal("none"),
  coverage: DryRunCoverageSchema,
  steps: z.array(DryRunStepSchema).min(1),
});
export type RunDryRunPreviewResult = z.infer<typeof RunDryRunPreviewResultSchema>;

export const RunPreviewStepSchema = z.union([DryRunStepSchema,
  z.strictObject({ nodeId: NodeIdSchema, state: z.literal("delegation-preview") }),
]);
export const RunDelegatedDryRunPreviewResultSchema = z.strictObject({
  kind: z.literal("delegated-dry-run-preview"),
  externalCommit: z.literal("none"),
  coverage: z.discriminatedUnion("state", [z.strictObject({ state: z.literal("full") }),
    z.strictObject({ state: z.literal("partial"), boundaryNodeId: NodeIdSchema, reason: z.literal("descendant-not-awaited") }),
  ]),
  steps: z.array(RunPreviewStepSchema).min(1),
});
export const RunPublicationDryRunPreviewResultSchema = z.strictObject({
  kind: z.literal("publication-dry-run-preview"),
  externalCommit: z.literal("none"),
  coverage: z.strictObject({ state: z.literal("full") }),
  steps: z.array(z.union([DryRunStepSchema, PublicationPreviewStepSchema])).min(1),
});
export const AnyRunPreviewStepSchema = z.union([RunPreviewStepSchema, PublicationPreviewStepSchema]);

const firstTransactionPreviewSchema = z.strictObject({
  kind: z.literal("dry-run-preview"),
  stoppedAtNodeId: NodeIdSchema,
  externalCommit: z.literal("none"),
  preview: TransactionDryRunPreviewSchema,
}).refine(({ stoppedAtNodeId, preview }) => stoppedAtNodeId === preview.nodeId
  && !(preview.probe.state === "not-required" && preview.probe.reason === "preview-only-sample"),
{ message: "first-transaction preview does not match its recorded boundary" })
  .transform(({ stoppedAtNodeId, preview, kind, externalCommit }): RunDryRunPreviewResult => ({
    kind, externalCommit,
    coverage: { state: "partial", boundaryNodeId: stoppedAtNodeId, reason: "historical-first-transaction-only" },
    steps: [{ nodeId: stoppedAtNodeId, state: "transaction-preview", preview, samples: [] }],
  }));

const transactionNumberPreviewSchema = RunDryRunPreviewResultSchema.refine(result =>
  result.steps.every(step => step.state !== "transaction-preview"
    || step.samples.every(sample => sample.value === DRY_RUN_TRANSACTION_NUMBER)),
{ message: "sample unavailable under the retained preview contract" });

const previewResultSchemas = new Map<string, z.ZodType<RunPreviewResult>>([
  ["f738e4b4f4f486242d97892b7927f1e5605823b687c59af9da799e83b2b6797b", firstTransactionPreviewSchema],
  ["328c2ad1f69a1425501408231a9f6cf22ec35a0abec986c98fdc7cba10e41077", transactionNumberPreviewSchema],
  ["aa91aab7f1fc10d775a82949af2ab3a7610f6c799dfc7c8678443a183f4776ff", transactionNumberPreviewSchema],
  ["56c14ccc71d195b045352f4a0c198b9fa0b87245ff4e399ff6f9ad4fe1589a1c", RunDryRunPreviewResultSchema],
  ["06bdc474498e86c00a7982fce5a5b223704504ccd91f8c4ed2f9fb5384c6984f", RunDelegatedDryRunPreviewResultSchema],
  ["2dbf8b1c9d095bae59c16f3243dfb05a01cdfdd7b3de8aff42ee3f25742ec373", RunPublicationDryRunPreviewResultSchema],
  [deriveSchemaHash(RunDryRunPreviewResultSchema, "output"), RunDryRunPreviewResultSchema],
  [deriveSchemaHash(RunDelegatedDryRunPreviewResultSchema, "output"), RunDelegatedDryRunPreviewResultSchema],
  [deriveSchemaHash(RunPublicationDryRunPreviewResultSchema, "output"), RunPublicationDryRunPreviewResultSchema],
]);

export function isRunPreviewSchemaHash(schemaHash: string): boolean {
  return previewResultSchemas.has(FingerprintSchema.parse(schemaHash));
}

export function readRunPreviewResult(result: Pick<RunResultRecord, "resultSchemaHash" | "result">): RunPreviewResult | undefined {
  const decoder = previewResultSchemas.get(result.resultSchemaHash);
  if (decoder === undefined) return undefined;
  if (result.result.schemaHash !== result.resultSchemaHash) throw new Error("preview-result-schema-identity-mismatch");
  return decoder.parse(result.result.value);
}
