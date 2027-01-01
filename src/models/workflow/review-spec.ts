import { z } from "zod";
import { NodeIdSchema, WorkflowIdSchema } from "../../rules/identity/ids.js";
import { ContractFieldPathSchema } from "../task/task-contract.js";
import { OperatorFieldDisplaySchema } from "./presentation.js";
import { ContractFieldSideSchema } from "../task/contract-vocabulary.js";

const ReviewIdSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const ReviewTextSchema = z.string().trim().min(1);
export const ReviewValueSchema = z.union([ReviewTextSchema,
  z.strictObject({ by: ReviewTextSchema, values: z.record(z.string(), ReviewTextSchema), otherwise: ReviewTextSchema })]);
export const ReviewDecisionInitialSchema = z.union([z.string(),
  z.strictObject({ by: ReviewTextSchema, values: z.record(z.string(), z.string()), otherwise: z.string() })]);
export const ReviewWhenSchema = z.array(z.record(z.string().min(1), z.array(z.string()).min(1))).min(1);
const Gate = { when: ReviewWhenSchema.optional() };
const ReviewReadLocationSchema = z.strictObject({
  stepKey: ReviewIdSchema,
  page: ReviewTextSchema,
  field: ReviewTextSchema,
});
export const WorkflowReviewSourceSchema = z.strictObject({
  origin: ReviewTextSchema,
  detail: ReviewTextSchema,
  read: ReviewReadLocationSchema.optional(),
  chain: z.array(z.strictObject({ label: ReviewTextSchema, detail: ReviewTextSchema,
    read: ReviewReadLocationSchema.optional() })),
});
const NodeFieldSchema = z.strictObject({ nodeId: NodeIdSchema, kind: ContractFieldSideSchema, fieldPath: ContractFieldPathSchema });
const FieldSchema = {
  id: ReviewIdSchema,
  source: WorkflowReviewSourceSchema,
  ...Gate,
};
const LabelledFieldSchema = { ...FieldSchema, label: ReviewTextSchema, example: ReviewValueSchema.optional() };
export const WorkflowReviewFieldSchema = z.union([
  z.strictObject({ ...FieldSchema, operatorField: ReviewTextSchema }),
  z.strictObject({ ...LabelledFieldSchema, display: OperatorFieldDisplaySchema.optional(), transactionFields: z.array(NodeFieldSchema).min(1) }),
  z.strictObject({ ...LabelledFieldSchema, display: OperatorFieldDisplaySchema.optional(), taskFields: z.array(NodeFieldSchema).min(1) }),
  z.strictObject({ ...LabelledFieldSchema, inputField: ContractFieldPathSchema }),
  z.strictObject({ ...LabelledFieldSchema,
    constant: z.strictObject({ nodeIds: z.array(NodeIdSchema).min(1), value: z.union([z.string().min(1), z.boolean(), z.number().finite()]) }) }),
]);
const LineBase = { id: ReviewIdSchema, nodeIds: z.array(NodeIdSchema).min(1), ...Gate };
export const WorkflowReviewLineSchema = z.union([
  z.strictObject({ ...LineBase, kind: z.enum(["action", "check", "read"]), text: ReviewTextSchema }),
  z.strictObject({ ...LineBase, kind: z.literal("click"), target: ReviewTextSchema }),
]);
export const WorkflowReviewPageSchema = z.strictObject({
  id: ReviewIdSchema,
  title: ReviewTextSchema,
  mode: z.enum(["Fill form", "Read only"]),
  nodeIds: z.array(NodeIdSchema).min(1),
  ...Gate,
  lines: z.array(WorkflowReviewLineSchema),
  fields: z.array(WorkflowReviewFieldSchema),
});
export const WorkflowReviewDecisionSchema = z.strictObject({
  id: ReviewIdSchema,
  label: ReviewTextSchema,
  reads: z.strictObject({ nodeId: NodeIdSchema, fieldPath: ContractFieldPathSchema }),
  nodeIds: z.array(NodeIdSchema).min(1),
  initial: ReviewDecisionInitialSchema,
  cancellation: z.strictObject({ label: ReviewTextSchema, then: ReviewTextSchema }).optional(),
  ...Gate,
  outcomes: z.array(z.strictObject({ value: z.string(), label: ReviewTextSchema.optional(), then: ReviewTextSchema.optional(),
    stops: z.literal(true).optional(), ...Gate })).min(1),
});
export const ReviewPickContentSchema = z.strictObject({
  title: ReviewTextSchema,
  columns: z.array(ReviewTextSchema).min(1),
  rows: z.array(z.strictObject({ cells: z.array(ReviewTextSchema).min(1), warningCell: z.int().positive().optional() })
    .refine(row => row.warningCell === undefined || row.warningCell < row.cells.length,
      { path: ["warningCell"], message: "Warning cell must be in the row" })).min(1),
  other: z.strictObject({ label: ReviewTextSchema, placeholder: ReviewTextSchema }).optional(),
  question: z.strictObject({ title: ReviewTextSchema, context: ReviewTextSchema }),
});
export const WorkflowStepReviewSchema = z.strictObject({
  ...Gate,
  pages: z.array(WorkflowReviewPageSchema),
  branchLabels: z.array(z.strictObject({ nodeId: NodeIdSchema, outcome: ReviewTextSchema, label: ReviewTextSchema })),
  branches: z.array(z.strictObject({ nodeId: NodeIdSchema, label: ReviewTextSchema.optional(), initial: ReviewValueSchema })).optional(),
  decisions: z.array(WorkflowReviewDecisionSchema).optional(),
  transactionHolds: z.array(z.strictObject({ nodeId: NodeIdSchema, failureCode: ReviewTextSchema })).optional(),
  starts: z.array(z.strictObject({ nodeId: NodeIdSchema, each: ReviewTextSchema, ...Gate })).optional(),
  optionsFrom: z.array(z.strictObject({ workflowId: WorkflowIdSchema, fields: z.array(ContractFieldPathSchema).min(1) })).optional(),
  outcomes: z.array(z.strictObject({ nodeId: NodeIdSchema, value: z.string().min(1), then: ReviewTextSchema, stops: z.boolean().optional() })).optional(),
  picks: z.array(ReviewPickContentSchema.extend({ nodeId: NodeIdSchema, ...Gate })).optional(),
});
type ReadonlyReview<Value> = Value extends readonly (infer Item)[] ? readonly ReadonlyReview<Item>[]
  : Value extends object ? { readonly [Key in keyof Value]: ReadonlyReview<Value[Key]> } : Value;
export type WorkflowStepReview = ReadonlyReview<z.input<typeof WorkflowStepReviewSchema>>;
