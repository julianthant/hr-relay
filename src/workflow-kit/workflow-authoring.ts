import { WorkbookRequirementDeclarationSchema, type WorkflowWorkbookRequirement } from "../models/dashboard/workbook-library.js";
import { deepFreeze } from "../rules/validation/immutability.js";
import type { z } from "zod";
import type { BrowserSystemIdSchema } from "../rules/identity/ids.js";
import type { StepLockReason, StepManualDeclaration } from "../models/workflow/step-omission.js";
import type { CompletionProgram } from "../models/workflow/completion.js";
import type { GraphNodeBase } from "../models/workflow/graph.js";
import { type WorkflowOperatorField, WorkflowStepOfSchema } from "../models/workflow/presentation.js";
import type { WorkflowStepOf } from "../models/workflow/presentation.js";
import type { AnyNodeEntry, BuiltFlow } from "./flow.js";
import type { WorkflowDescriptor } from "./workflow.js";

export function defineWorkflowStep<const Key extends string>(
  step: Readonly<{ key: Key; label: string }>,
): WorkflowStepOf<Key> {
  return Object.freeze(WorkflowStepOfSchema(step.key).parse(step));
}

export function requireFact<Value>(
  value: Value | null | undefined,
  nodeId: string,
  path: string,
): Value {
  if (value === null || value === undefined) {
    throw new Error(`workflow bind requires ${nodeId}.${path}, which is ${value === null ? "null" : "absent"}`);
  }
  return value;
}

export interface WorkflowDescriptorSpec<
  InputSchema extends z.ZodType,
  ResultSchema extends z.ZodType,
  Nodes extends readonly GraphNodeBase[],
  Completion extends CompletionProgram | undefined,
  S extends Readonly<Record<string, AnyNodeEntry>>,
  D extends readonly (keyof S & string)[],
> extends Omit<
  WorkflowDescriptor<InputSchema, ResultSchema, Nodes, Completion, S, D>,
  "id" | "contractFingerprint" | "input" | "result" | "nodes" | "scenarios" | "timeline"
  | "timelineDeclared" | "nodePurposes" | "stepOmissions" | "startRows" | "stepLocks" | "requiredWorkbookFields" | "workbookReference"
> {
  readonly id: string;
  readonly contractFingerprint: string;
  readonly requiredWorkbookFields?: readonly string[];
  readonly workbookReference?: WorkflowWorkbookRequirement["workbookReference"];
  readonly workbookCheck?: WorkflowWorkbookRequirement["workbookCheck"];
  readonly scenarios: readonly [string, ...string[]];
  readonly timeline?: readonly Readonly<{
    key: string;
    label: string;
    nodes: readonly string[];
    description?: string;
    operatorFields?: readonly WorkflowOperatorField[];
    system?: z.input<typeof BrowserSystemIdSchema> | "local";
    selection?: Readonly<{ inputField: string; selectedWhen: boolean }>;
    manual?: StepManualDeclaration;
    locked?: StepLockReason;
  }>[];
  readonly nodePurposes?: readonly Readonly<{ nodeId: string; purpose: string }>[];
  readonly flow: BuiltFlow<InputSchema, ResultSchema, Nodes, S, D>;
}

export function parseWorkbookRequirement(requiredWorkbookFields: unknown, workbookReference: unknown, workbookCheck: unknown): Readonly<{
  requiredWorkbookFields: readonly string[];
  workbookReference?: WorkflowWorkbookRequirement["workbookReference"];
  workbookCheck?: WorkflowWorkbookRequirement["workbookCheck"];
}> {
  const parsed = WorkbookRequirementDeclarationSchema.parse({
    requiredWorkbookFields: requiredWorkbookFields === undefined ? [] : requiredWorkbookFields,
    ...(workbookReference === undefined ? {} : { workbookReference }),
    ...(workbookCheck === undefined ? {} : { workbookCheck }),
  });
  return deepFreeze({ requiredWorkbookFields: parsed.requiredWorkbookFields,
    ...(parsed.workbookReference === undefined ? {} : { workbookReference: parsed.workbookReference }),
    ...(parsed.workbookCheck === undefined ? {} : { workbookCheck: parsed.workbookCheck }) });
}
