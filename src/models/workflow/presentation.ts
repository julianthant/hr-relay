import { z } from "zod";
import { ContractFieldPathSchema } from "../task/task-contract.js";
import { BrowserSystemIdSchema, NodeIdSchema, slugSchema } from "../../rules/identity/ids.js";
import { ChildVisibilitySchema } from "./delegation-policy.js";
import { ContractFieldSideSchema } from "../task/contract-vocabulary.js";
import { RunOutcomeToneSchema, RowShapeSchema } from "./presentation-vocabulary.js";

import type { DetailProjectionSpecRuntimeSchema, SubjectProjectionSpecRuntimeSchema, DurableArtifactProjectionSpecRuntimeSchema } from "./presentation-projections.js";
export type DetailProjectionSpecRuntime = z.infer<typeof DetailProjectionSpecRuntimeSchema>;
export type SubjectProjectionSpecRuntime = z.infer<typeof SubjectProjectionSpecRuntimeSchema>;
export type DurableArtifactProjectionSpecRuntime = z.infer<typeof DurableArtifactProjectionSpecRuntimeSchema>;

export {
  type DetailCondition, DetailProjectionSpecRuntimeSchema,
  SubjectProjectionSpecRuntimeSchema, ResultTitleProjectionSchema,
  type ResultTitleProjection, ResultSubtitleProjectionSchema, type ResultSubtitleProjection,
  OutcomeProjectionSchema, type OutcomeProjection, ArtifactSinkIdSchema, ArtifactSinkKeySchema,
  type ArtifactSinkId, DurableArtifactProjectionSpecRuntimeSchema,
  StepProjectionSchema, type StepProjection,
  GateProjectionDefinitionSchema, type GateProjectionDefinition,
} from "./presentation-projections.js";

export const ICON_NAMES = [
  "Search", "Users", "UserMinus", "UserPlus", "FileScan", "FileText",
  "ClipboardCheck", "Upload", "CalendarClock", "ShieldCheck", "Building2",
] as const;
export const IconNameSchema = z.enum(ICON_NAMES);
export type IconName = z.infer<typeof IconNameSchema>;

export const WorkflowCategorySchema = z.enum([
  "search", "onboarding", "separation", "documents", "timekeeping", "operations",
]);
export type WorkflowCategory = z.infer<typeof WorkflowCategorySchema>;

export const WorkflowCodeSchema = z.string().regex(
  /^[a-z]{2,4}$/,
  "workflow code must be two to four lowercase letters",
);
export type WorkflowCode = z.infer<typeof WorkflowCodeSchema>;

export const InputSubjectSchema = z.enum(["eid", "name", "email", "document", "none"]);
export type InputSubject = z.infer<typeof InputSubjectSchema>;

export type RowShape = z.infer<typeof RowShapeSchema>;

export const SurfaceShapeSchema = z.union([
  z.strictObject({ shape: RowShapeSchema }),
  z.strictObject({ resolveShape: z.literal("by-input") }),
]);
export type SurfaceShape = z.infer<typeof SurfaceShapeSchema>;

export const VerdictKeySchema = z.string().regex(
  /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
  "verdict key must be kebab-case",
);
export type VerdictKey = z.infer<typeof VerdictKeySchema>;

export const VerdictDefinitionSchema = z.strictObject({
  key: VerdictKeySchema,
  label: z.string().min(1),
  tone: z.enum([...RunOutcomeToneSchema.options, "danger"]),
  tag: z.boolean().optional(),
});
export type VerdictDefinition = z.infer<typeof VerdictDefinitionSchema>;

export const EnqueuePolicySchema = z.enum(["reject-active", "supersede-active", "allow-parallel"]);
export type EnqueuePolicy = z.infer<typeof EnqueuePolicySchema>;

export const CommandActionIdSchema = z.enum([
  "retry", "restart", "cancel", "bump", "rename", "delete",
  "edit-checkpoint", "recheck-write", "resolve-write-absent",
]);
export const NavigationActionIdSchema = z.enum(["open-review", "open-evidence"]);
export const WorkflowActionIdSchema = z.enum([
  ...CommandActionIdSchema.options,
  ...NavigationActionIdSchema.options,
]);
export type WorkflowActionId = z.infer<typeof WorkflowActionIdSchema>;

export const ActionConditionRuleSchema = z.strictObject({
  action: WorkflowActionIdSchema,
  requires: z.enum(["gate-open", "write-parked", "failed", "terminal", "has-review-panel"]),
});
export type ActionConditionRule = z.infer<typeof ActionConditionRuleSchema>;

export const WorkflowActionPolicySchema = z.strictObject({
  enabled: z.array(WorkflowActionIdSchema).min(1),
  conditions: z.array(ActionConditionRuleSchema).optional(),
});
export type WorkflowActionPolicy = z.infer<typeof WorkflowActionPolicySchema>;

export const STANDARD_WORKFLOW_ACTIONS: WorkflowActionPolicy = Object.freeze(
  WorkflowActionPolicySchema.parse({
    enabled: ["retry", "restart", "cancel", "bump", "rename", "delete"],
  }),
);

export const EditDataFieldSchema = z.strictObject({
  nodeId: NodeIdSchema,
  fieldPath: ContractFieldPathSchema,
  label: z.string().min(1),
});
export const EditDataPolicySchema = z.union([
  z.boolean(),
  z.strictObject({ fields: z.array(EditDataFieldSchema).min(1) }),
]);

export const WorkflowCapabilitiesSchema = z.strictObject({
  review: z.boolean(),
  editData: EditDataPolicySchema,
  delegationDisplay: ChildVisibilitySchema.optional(),
  singleAcquisitionPerSystemPerClaim: z.literal(true).optional(),
  dryRunOnly: z.literal(true).optional(),
  requiresInquiryReceipt: z.enum(["always", "delegated"]).optional(),
});
export type WorkflowCapabilities = z.infer<typeof WorkflowCapabilitiesSchema>;
export const TimelineCategoryKeySchema = slugSchema("timeline category key must be a kebab-case slug");
export type TimelineCategoryKey = z.infer<typeof TimelineCategoryKeySchema>;

export const WorkflowStepSchema = z.strictObject({
  key: TimelineCategoryKeySchema,
  label: z.string().min(1),
});
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export const WorkflowStepOfSchema = <const Key extends string>(key: Key) =>
  WorkflowStepSchema.extend({ key: TimelineCategoryKeySchema.and(z.literal(key)) });
export type WorkflowStepOf<Key extends string> = z.infer<ReturnType<typeof WorkflowStepOfSchema<Key>>>;

export const StartStepSelectionSchema = z.strictObject({ inputField: z.string().regex(/^[a-z][A-Za-z0-9]*$/u), selectedWhen: z.boolean() });

export const OperatorFieldDisplaySchema = z.strictObject({
  cases: z.array(z.strictObject({ value: z.union([z.string(), z.number(), z.boolean()]), text: z.string().trim().min(1) })).min(1),
}).superRefine((display, context) => {
  if (new Set(display.cases.map(entry => entry.value)).size !== display.cases.length) {
    context.addIssue({ code: "custom", path: ["cases"], message: "operator display values must be unique typed literals" });
  }
});
export interface OperatorFieldDisplay {
  readonly cases: readonly Readonly<{ value: string | number | boolean; text: string }>[];
}
export interface WorkflowOperatorField {
  readonly visibility?: "logs";
  readonly example?: string;
  readonly label: string;
  readonly display?: OperatorFieldDisplay;
  readonly sources: readonly Readonly<{ nodeId: string; kind: "input" | "output"; fieldPath: string }>[];
}
export const WorkflowOperatorFieldSchema = z.strictObject({
  visibility: z.literal("logs").optional(),
  example: z.string().trim().min(1).optional(),
  label: z.string().trim().min(1),
  display: OperatorFieldDisplaySchema.optional(),
  sources: z.array(z.strictObject({ nodeId: NodeIdSchema, kind: ContractFieldSideSchema, fieldPath: ContractFieldPathSchema })).min(1),
});

export const TimelineCategorySpecSchema = z.strictObject({
  key: TimelineCategoryKeySchema,
  label: z.string().min(1),
  selection: StartStepSelectionSchema.optional(),
  description: z.string().trim().min(1).optional(),
  operatorFields: z.array(WorkflowOperatorFieldSchema).optional(),
  system: z.union([BrowserSystemIdSchema, z.literal("local")]).optional(),
  nodes: z.array(NodeIdSchema).min(1),
});
export type TimelineCategorySpec = z.infer<typeof TimelineCategorySpecSchema>;

export const TimelineCategoryProjectionSchema = z.strictObject({
  key: TimelineCategoryKeySchema,
  label: z.string().min(1),
  selection: StartStepSelectionSchema.optional(),
  description: z.string().trim().min(1).optional(),
  operatorFields: z.array(WorkflowOperatorFieldSchema).optional(),
  system: z.union([BrowserSystemIdSchema, z.literal("local")]).optional(),
  nodes: z.array(z.strictObject({ id: NodeIdSchema, label: z.string().min(1) })).min(1),
});
export type TimelineCategoryProjection = z.infer<typeof TimelineCategoryProjectionSchema>;

export const NodePurposeSpecSchema = z.strictObject({
  nodeId: NodeIdSchema,
  purpose: z.string().min(1),
});
export type NodePurposeSpec = z.infer<typeof NodePurposeSpecSchema>;
