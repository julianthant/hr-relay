import { WorkStudyInput } from "../../models/workflows/work-study/input.js";
import { WorkStudyPlanSchema } from "../../models/workflows/work-study/read-transaction-plan.js";
import { WorkStudyResultSchema } from "../../models/workflows/work-study/result.js";
import type { ReadRecordsCheckpoint, RecordsSubject, WorkflowRecordsDeclaration } from "../../workflow-kit/records-declaration.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { workStudyReferenceCheckDefinition } from "./steps/reference-check/step.js";
import { workStudyTransactionDefinition } from "./steps/transaction/step.js";
import { workStudyUcpathAuthDefinition } from "./steps/ucpath-auth/step.js";
import { workStudyWorkflow } from "./workflow.js";

function resultPlan(value: unknown) {
  if (value === undefined) return { parsed: undefined, plan: undefined };
  const parsed = WorkStudyResultSchema.safeParse(value);
  return { parsed, plan: parsed.success ? parsed.data.plan : undefined };
}

function storedPlan(plan: ReturnType<typeof resultPlan>["plan"], checkpoint: ReadRecordsCheckpoint) {
  if (plan !== undefined) return { plan, stored: undefined };
  const stored = checkpoint("transaction-plan", WorkStudyPlanSchema);
  return { plan: stored.state === "available" ? stored.value : undefined, stored };
}

function recordsSubject(input: unknown, value: unknown, checkpoint: ReadRecordsCheckpoint): RecordsSubject {
  const parsedInput = WorkStudyInput.safeParse(input);
  const result = resultPlan(value);
  const { plan, stored } = storedPlan(result.plan, checkpoint);
  const eid = plan === undefined ? (parsedInput.success ? parsedInput.data.emplId : undefined) : plan.emplId;
  const inputUnreadable = !parsedInput.success;
  const resultUnreadable = result.parsed !== undefined && !result.parsed.success;
  const storedOlder = stored !== undefined && stored.state === "older-format";
  return {
    eid, name: plan === undefined ? undefined : plan.name, job: plan === undefined ? undefined : plan.current.positionNumber,
    unavailableReason: eid === undefined && (inputUnreadable || resultUnreadable || storedOlder) ? "older-evidence-format" : undefined,
  };
}

const records: WorkflowRecordsDeclaration = {
  subject: (run, result, checkpoint) => recordsSubject(run.input.parsed.value, result?.result.value, checkpoint),
};

export const registration = deepFreeze({
  records,
  definition: workStudyWorkflow,
  loadStore: async () => (await import("./task-registry.js")).workStudyStore,
  proofs: [defineStepProof(workStudyWorkflow, workStudyUcpathAuthDefinition), defineStepProof(workStudyWorkflow, workStudyTransactionDefinition),
    defineStepProof(workStudyWorkflow, workStudyReferenceCheckDefinition)],
} as const);
