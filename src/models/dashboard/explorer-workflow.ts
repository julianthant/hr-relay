import { z } from "zod";
import { failureCodeFromTaskCode, operatorFailureSentence } from "../failures/error-catalog.js";
import { isUnlistedStorageFailure, operatorFailureLabel } from "../failures/failure-labels.js";
import { ExplorerReviewSpecSchema } from "./explorer-review-spec.js";
import { BrowserSystemIdSchema, FingerprintSchema, NodeIdSchema, TaskIdSchema, WorkflowIdSchema } from "../../rules/identity/ids.js";
import { SecretNameSchema } from "../config/secret-names.js";
import { WorkflowModuleRoleSchema } from "../../workflow-kit/validation/module-role.js";
import { WorkflowOperatorFieldSchema, TimelineCategoryKeySchema, WorkflowCodeSchema } from "../workflow/presentation.js";
import { RowShapeSchema } from "../workflow/presentation-vocabulary.js";
import { SourceLinkWireSchema } from "./explorer-task.js";
import {
  ExplorerProseWireSchema, ExplorerNodeWireSchema, type ExplorerNodeWire, ExplorerEdgeWireSchema,
  ExplorerScenarioWireSchema,
} from "./explorer-node.js";

type ReviewBlock = z.infer<typeof ExplorerReviewSpecSchema>["steps"][number]["blocks"][number];
type Decision = Extract<ReviewBlock, { kind: "decision" }>;

function validateNodeReview(node: ExplorerNodeWire, decisions: Decision[], issue: (message: string) => void): void {
  if (node.shape.kind === "branch") for (const branch of node.shape.cases) {
    if (!decisions.some(decision => decision.id === node.id && decision.outcomes.some(outcome => outcome.value === branch.name))) issue(`review omits branch outcome ${node.id}/${branch.name}`);
  }
  for (const task of node.tasks) for (const code of task.errorCodes) {
    const catalogCode = failureCodeFromTaskCode(code);
    if (isUnlistedStorageFailure(catalogCode)) continue;
    const [label, sentence] = [operatorFailureLabel(catalogCode), `${operatorFailureSentence(catalogCode)} `];
    if (!decisions.some(decision => decision.outcomes.some(outcome => outcome.value === code && outcome.stops && outcome.label === label && outcome.then.startsWith(sentence)))) {
      issue(`review omits declared failure ${node.id}/${task.taskId}/${code}`);
    }
  }
}

export const ExplorerWorkflowWireSchema = z.strictObject({
  id: WorkflowIdSchema,
  label: z.string().min(1),

  summary: ExplorerProseWireSchema,
  code: WorkflowCodeSchema,
  icon: z.string().min(1),
  category: z.string().min(1),

  role: WorkflowModuleRoleSchema,
  version: z.number().int().positive(),
  contractFingerprint: FingerprintSchema,

  reviewSpec: ExplorerReviewSpecSchema,
  definitionPreview: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("unavailable"), reason: z.string().min(1) }),
    z.strictObject({
      state: z.literal("compiled"),
      groups: z.array(z.strictObject({
        key: z.string().min(1),
        label: z.string().min(1),
        description: z.string().min(1).optional(),
        system: z.union([BrowserSystemIdSchema, z.literal("local")]).optional(),
        operatorFields: z.array(WorkflowOperatorFieldSchema).optional(),
        entries: z.array(z.strictObject({
          id: NodeIdSchema,
          kind: z.enum(["task", "parallel", "delegate", "gate", "transaction", "branch"]),
          nodeIds: z.array(NodeIdSchema).min(1),
          dependsOn: z.array(NodeIdSchema),
          taskIds: z.array(TaskIdSchema),
        })).min(1),
      })).min(1),
      systemsFirstUse: z.array(BrowserSystemIdSchema),
    }),
  ]),

  surfaceShape: z.enum([...RowShapeSchema.options, "by-input"]),
  enqueue: z.string().min(1),

  inputSubject: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("fixed"), value: z.string().min(1) }),
    z.strictObject({ state: z.literal("derived") }),
  ]),
  actions: z.array(z.string().min(1)),
  systems: z.array(z.string().min(1)),
  requires: z.array(SecretNameSchema),
  inputSchemaHash: FingerprintSchema,
  canonicalInputSchemaHash: FingerprintSchema,
  resultSchemaHash: FingerprintSchema,
  resultDependsOn: z.array(NodeIdSchema),
  verdicts: z.array(z.strictObject({
    key: z.string().min(1),
    label: z.string().min(1),
    tone: z.string().min(1),
  })),
  capabilities: z.strictObject({
    review: z.boolean(),
    editData: z.enum(["none", "all", "declared-fields"]),
  }),

  surfaces: z.strictObject({
    inputRun: z.discriminatedUnion("state", [
      z.strictObject({
        state: z.literal("declared"),
        placeholder: z.string().min(1),
        supportsDryRun: z.boolean(),
      }),
      z.strictObject({ state: z.literal("absent") }),
    ]),
    intake: z.discriminatedUnion("state", [
      z.strictObject({ state: z.literal("declared"), targetCount: z.number().int().nonnegative() }),
      z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
    ]),
  }),
  nodes: z.array(ExplorerNodeWireSchema).min(1),

  timeline: z.array(z.strictObject({
    key: TimelineCategoryKeySchema,
    label: z.string().min(1),
    nodes: z.array(NodeIdSchema).min(1),
    description: z.string().min(1).optional(),
    system: z.union([BrowserSystemIdSchema, z.literal("local")]).optional(),
    operatorFields: z.array(WorkflowOperatorFieldSchema).optional(),
  })).min(1),
  edges: z.array(ExplorerEdgeWireSchema),
  scenarios: z.array(ExplorerScenarioWireSchema),
  sources: z.strictObject({
    descriptor: SourceLinkWireSchema,
    module: SourceLinkWireSchema,
  }),
}).superRefine((workflow, context) => {
  const reviewSteps = workflow.reviewSpec.steps;
  if (JSON.stringify(reviewSteps.map(step => [step.id, step.title])) !== JSON.stringify(workflow.timeline.map(group => [group.key, group.label]))) {
    context.addIssue({ code: "custom", path: ["reviewSpec", "steps"], message: "review steps must cover the ordered timeline exactly, titled by its labels" });
  }
  for (const [stepIndex, step] of reviewSteps.entries()) {
    const group = workflow.timeline.find(candidate => candidate.key === step.id);
    if (group === undefined) continue;
    const decisions = step.blocks.flatMap(block => block.kind === "decision" ? [block] : []);
    const issue = (message: string) => { context.addIssue({ code: "custom", path: ["reviewSpec", "steps", stepIndex, "blocks"], message }); };
    for (const node of workflow.nodes.filter(candidate => group.nodes.includes(candidate.id))) {
      validateNodeReview(node, decisions, issue);
    }
  }
}).superRefine((workflow, context) => {
  const graphNodeIds = new Set(workflow.nodes.map(({ id }) => String(id)));
  const groupKeys = new Set<string>();
  const timelineNodeIds = new Set<string>();
  for (const [groupIndex, group] of workflow.timeline.entries()) {
    if (groupKeys.has(group.key)) {
      context.addIssue({
        code: "custom",
        path: ["timeline", groupIndex, "key"],
        message: `timeline repeats group key ${group.key}`,
      });
    }
    groupKeys.add(group.key);
    for (const [nodeIndex, nodeId] of group.nodes.entries()) {
      const id = String(nodeId);
      if (!graphNodeIds.has(id)) {
        context.addIssue({
          code: "custom",
          path: ["timeline", groupIndex, "nodes", nodeIndex],
          message: `timeline names unknown node ${id}`,
        });
      }
      if (timelineNodeIds.has(id)) {
        context.addIssue({
          code: "custom",
          path: ["timeline", groupIndex, "nodes", nodeIndex],
          message: `timeline repeats node ${id}`,
        });
      }
      timelineNodeIds.add(id);
    }
  }
  for (const node of workflow.nodes) {
    const id = String(node.id);
    if (!timelineNodeIds.has(id)) {
      context.addIssue({
        code: "custom",
        path: ["timeline"],
        message: `timeline omits graph node ${id}`,
      });
    }
  }
});
export type ExplorerWorkflowWire = z.infer<typeof ExplorerWorkflowWireSchema>;
