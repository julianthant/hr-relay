import { WorkStudyInput } from "../../models/workflows/work-study/input.js";
import { WorkStudyPlanSchema } from "../../models/workflows/work-study/read-transaction-plan.js";
import { UcpathReadPayPathPosition } from "../../models/systems/ucpath/read-paypath-position.js";
import type { ReadRecordsCheckpoint, RecordsSubject, WorkflowRecordsDeclaration } from "../../workflow-kit/records-declaration.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { workStudyReferenceCheckDefinition } from "./steps/reference-check/step.js";
import { TransactionResultSchema, workStudyTransactionDefinition } from "./steps/transaction/step.js";
import { workStudyUcpathAuthDefinition } from "./steps/ucpath-auth/step.js";
import { workStudyWorkflow } from "./workflow.js";

function resultPlan(value: unknown) {
  if (value === undefined) return { parsed: undefined, plan: undefined };
  const parsed = TransactionResultSchema.safeParse(value);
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
  const inputUnreadable = !parsedInput.success;
  const resultUnreadable = result.parsed !== undefined && !result.parsed.success;
  const storedOlder = stored !== undefined && stored.state === "older-format";
  if (inputUnreadable || resultUnreadable || storedOlder) return { unavailableReason: "older-evidence-format" };
  if (plan === undefined) {
    const read = checkpoint("paypath-position", UcpathReadPayPathPosition.output);
    if (read.state === "older-format") return { unavailableReason: "older-evidence-format" };
    if (read.state === "absent") return { unavailableReason: "identity-not-verified" };
    return { eid: read.value.emplId, name: read.value.displayedName, job: { kind: "position-number", number: read.value.position.positionNumber } };
  }
  return { eid: plan.emplId, name: plan.name, job: { kind: "position-number", number: plan.current.positionNumber } };
}

const records: WorkflowRecordsDeclaration = {
  subject: (run, result, checkpoint) => {
    const subject = recordsSubject(run.input.parsed.value, result?.result.value, checkpoint);
    if (subject.unavailableReason === "older-evidence-format") return subject;
    return run.envelope.stepOmissions?.some(entry => entry.step === "ucpath-auth")
      ? { unavailableReason: "identity-not-verified" } : subject;
  },
};

export const registration = deepFreeze({
  developmentListing: "family",
  records,
  definition: workStudyWorkflow,
  loadStore: async () => (await import("./task-registry.js")).workStudyStore,
  proofs: [defineStepProof(workStudyWorkflow, workStudyUcpathAuthDefinition), defineStepProof(workStudyWorkflow, workStudyTransactionDefinition),
    defineStepProof(workStudyWorkflow, workStudyReferenceCheckDefinition)],
} as const);
