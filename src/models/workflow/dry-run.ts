import type { RunPreviewResult, RunResultRecord } from "../run/result.js";
import { z } from "zod";
import { TerminalNotRunReasonSchema } from "../run/lifecycle-vocabulary.js";
import { NodeIdSchema } from "../../rules/identity/ids.js";
import { TransactionDryRunPreviewSchema } from "../../rules/write-safety/write-safety-primitives.js";

type SavePreview = Readonly<{ nodeId: string; state: "previewed"; date?: { label: string; value: string } }>
  | Readonly<{ nodeId: string; state: "skipped"; reason: string }>
  | Readonly<{ nodeId: string; state: "unavailable" }>;

export type PreviewPresentation = (preview: RunPreviewResult, result: RunResultRecord, read: (nodeId: string) => unknown) => SavePreview | undefined;

export const delegationPreview = Symbol("delegationPreview");
export type PreviewTarget = z.ZodType & { readonly [delegationPreview]?: (preview: RunPreviewResult, result: RunResultRecord) => boolean };

export const DRY_RUN_TRANSACTION_NUMBER = "T000000000000";
export const DRY_RUN_I9_PROFILE_ID = "9999999";

export const DryRunSampleSchema = z.strictObject({
  label: z.literal("dry-run sample"),
  sourceNodeId: NodeIdSchema,
  field: z.string().min(1),
  value: z.enum([DRY_RUN_TRANSACTION_NUMBER, DRY_RUN_I9_PROFILE_ID]),
});
export type DryRunSample = z.infer<typeof DryRunSampleSchema>;

export const DryRunCoverageSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("full") }),
  z.strictObject({ state: z.literal("partial"), boundaryNodeId: NodeIdSchema,
    reason: z.literal("historical-first-transaction-only") }),
]);

export const DryRunStepSchema = z.discriminatedUnion("state", [
  z.strictObject({ nodeId: NodeIdSchema, state: z.literal("exercised") }),
  z.strictObject({ nodeId: NodeIdSchema, state: z.literal("transaction-preview"), preview: TransactionDryRunPreviewSchema,
    samples: z.array(DryRunSampleSchema) }),
  z.strictObject({ nodeId: NodeIdSchema, state: z.literal("unavailable"), reason: z.literal("requires-unsubmitted-output") }),
  z.strictObject({ nodeId: NodeIdSchema, state: z.literal("not-run"), reason: TerminalNotRunReasonSchema.extract(["condition-false", "branch-not-selected", "step-omitted", "operator-asserted"]) }),
]);
export type DryRunStep = z.infer<typeof DryRunStepSchema>;
export const PublicationPreviewStepSchema = z.strictObject({ nodeId: NodeIdSchema, state: z.literal("publication-preview") });

export interface DryRunBinding {
  readonly prepare: unknown;
  readonly commit: unknown;
  readonly samples: readonly DryRunSample[];
}
export interface DryRunScope {
  readonly transactions: readonly Extract<DryRunStep, { state: "transaction-preview" }>[];
}

export function containsDryRunSample(value: unknown): boolean {
  if (typeof value === "string") return value.includes(DRY_RUN_TRANSACTION_NUMBER)
    || value.split(/\D/u).includes(DRY_RUN_I9_PROFILE_ID);
  if (Array.isArray(value)) return value.some(containsDryRunSample);
  return value !== null && typeof value === "object" && Object.values(value).some(containsDryRunSample);
}
