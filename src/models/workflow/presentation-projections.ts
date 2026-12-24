import { z } from "zod";
import { ContractFieldPathSchema } from "../task/task-contract.js";
import { NodeIdSchema, TaskIdSchema } from "../../rules/identity/ids.js";
import { DetailDisplayKindSchema, GateResolverKindSchema, RunOutcomeToneSchema } from "./presentation-vocabulary.js";

const DetailConditionSchema = z.strictObject({
  source: z.strictObject({ kind: z.enum(["input", "result"]), fieldPath: ContractFieldPathSchema }),
  equals: z.union([z.string(), z.number(), z.boolean()]),
});
export type DetailCondition = z.input<typeof DetailConditionSchema>;

export const DetailProjectionSpecRuntimeSchema = z.strictObject({
  key: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "detail key must be kebab-case"),
  label: z.string().min(1),
  source: z.union([
    z.strictObject({ nodeId: NodeIdSchema, fieldPath: ContractFieldPathSchema }),
    z.strictObject({ kind: z.literal("result"), fieldPath: ContractFieldPathSchema }),
    z.strictObject({ kind: z.literal("input-title") }),
  ]),
  display: DetailDisplayKindSchema,
  queue: z.strictObject({
    order: z.number().int().min(1).max(3),
    from: z.array(z.strictObject({ nodeId: NodeIdSchema, fieldPath: ContractFieldPathSchema, only: ContractFieldPathSchema.optional(),
      provenWhen: z.strictObject({ fieldPath: ContractFieldPathSchema, equals: z.string().min(1) }).optional() })).min(1).readonly().optional(),
    words: z.record(z.string().min(1), z.string().min(1)).optional(),
    groupable: z.literal(true).optional(),
  }).optional(),
  when: DetailConditionSchema.optional(),
});

type QueueSource = Readonly<{ nodeId: string; fieldPath: string; only?: string; provenWhen?: Readonly<{ fieldPath: string; equals: string }> }>;
export function queueSourcesOf({ source, queue }: Readonly<{
  source: QueueSource | Readonly<{ kind: "result" | "input-title" }>;
  queue?: Readonly<{ from?: readonly QueueSource[] }>;
}>): readonly QueueSource[] {
  if (queue === undefined) return [];
  return [...("nodeId" in source ? [source] : []), ...(queue.from ?? [])];
}

export const SubjectProjectionSpecRuntimeSchema = z.strictObject({
  nodeId: NodeIdSchema,
  fieldPath: ContractFieldPathSchema,
  eidFieldPath: ContractFieldPathSchema.optional(),
});

export const ResultTitleProjectionSchema = z.strictObject({
  fieldPath: ContractFieldPathSchema,
  display: z.literal("person-name"),
  protectedInput: z.literal("eid").optional(),
});
export type ResultTitleProjection = z.input<typeof ResultTitleProjectionSchema>;

export const ResultSubtitleProjectionSchema = z.strictObject({
  fieldPath: ContractFieldPathSchema,
  display: z.literal("eid"),
});
export type ResultSubtitleProjection = z.input<typeof ResultSubtitleProjectionSchema>;

export const OutcomeProjectionSchema = z.strictObject({
  fieldPath: ContractFieldPathSchema,
  cases: z.array(z.strictObject({
    value: z.string().min(1),
    label: z.string().min(1),
    tone: RunOutcomeToneSchema,
  })).min(1),
}).superRefine((projection, context) => {
  if (new Set(projection.cases.map(entry => entry.value)).size !== projection.cases.length) {
    context.addIssue({ code: "custom", path: ["cases"], message: "outcome projection values must be unique" });
  }
});
export type OutcomeProjection = z.input<typeof OutcomeProjectionSchema>;

export const ArtifactSinkIdSchema = z.enum(["xlsx-retention", "documents-file"]);
export const ArtifactSinkKeySchema = z.union([z.literal("xlsx-retention"), z.string().regex(/^documents-file-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)]);
export type ArtifactSinkId = z.infer<typeof ArtifactSinkIdSchema>;

export const DurableArtifactProjectionSpecRuntimeSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "artifact projection id must be kebab-case"),
  source: z.strictObject({
    nodeId: NodeIdSchema,
    fieldPath: ContractFieldPathSchema,
  }),
  keyFields: z.array(ContractFieldPathSchema).min(1),
  sink: ArtifactSinkIdSchema,
  blocking: z.literal(true),
});

export const StepProjectionSchema = z.strictObject({
  key: z.string().regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/(?:prepare|commit))?$/,
    "step key must be a node id with an optional /prepare or /commit arm",
  ),
  nodeId: NodeIdSchema,
  label: z.string().min(1),
  kind: z.enum(["task", "prepare", "commit", "branch", "parallel", "child-run", "gate"]),
  taskId: TaskIdSchema.optional(),
  conditional: z.boolean(),
});
export type StepProjection = z.infer<typeof StepProjectionSchema>;

export const GateProjectionDefinitionSchema = z.strictObject({
  nodeId: NodeIdSchema,
  label: z.string().min(1),
  statusKey: z.string().regex(/^[a-z][A-Za-z0-9]*$/, "status key must be camelCase").optional(),
  resolvedBy: GateResolverKindSchema,
});
export type GateProjectionDefinition = z.infer<typeof GateProjectionDefinitionSchema>;
