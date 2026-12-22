import type { RunRecord } from "../../models/run/record.js";
import type { RunResultRecord } from "../../models/run/result.js";
import { MatchActiveEmploymentOutputSchema } from "../../models/workflows/separations/match-active-employment.js";
import { SeparationsResultSchema } from "../../models/workflows/separations/result.js";
import { VerifyIdentityApprovalOutputSchema } from "../../models/workflows/separations/verify-identity-approval.js";
import { deriveCanonicalPerson } from "../../rules/runs/summary-derivation.js";
import type { ReadRecordsCheckpoint, RecordsSubject, WorkflowRecordsDeclaration } from "../../workflow-kit/records-declaration.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { separationsIdentityCheckDefinition } from "./steps/identity-check/step.js";
import { separationsKronosTimecardDefinition } from "./steps/kronos-timecard/step.js";
import { separationsKualiReadDefinition } from "./steps/kuali-extraction/step.js";
import { separationsKualiFinalizationDefinition } from "./steps/kuali-finalization/step.js";
import { separationsReferenceCheckDefinition } from "./steps/reference-check/step.js";
import { separationsUcpathTerminationDefinition } from "./steps/ucpath-transaction/step.js";
import { separationsWorkflow } from "./workflow.js";

function completedSubject(run: RunRecord, result: RunResultRecord | undefined): RecordsSubject | undefined {
  const person = deriveCanonicalPerson(run, result ?? null);
  if (person.state !== "available") return result === undefined ? undefined : { unavailableReason: "older-evidence-format" };
  const { approved, employment } = SeparationsResultSchema.parse(result?.result.value);
  return { eid: person.identity, name: approved.ucpathName, job: { kind: "employment-record-number", number: employment.emplRecord } };
}

function recordsSubject(run: RunRecord, result: RunResultRecord | undefined, checkpoint: ReadRecordsCheckpoint): RecordsSubject {
  const completed = completedSubject(run, result);
  if (completed?.unavailableReason === "older-evidence-format") return completed;
  if (run.envelope.stepOmissions?.some(entry => entry.step === "identity-check")) return { unavailableReason: "identity-not-verified" };
  if (completed !== undefined) return completed;
  const approval = checkpoint("approval", VerifyIdentityApprovalOutputSchema);
  if (approval.state === "older-format") return { unavailableReason: "older-evidence-format" };
  const approved = approval.state === "available" ? approval.value.approved : undefined;
  if (approved === undefined) return {};
  const employment = checkpoint("employment", MatchActiveEmploymentOutputSchema);
  return { eid: approved.emplId, name: approved.ucpathName, job: employment.state === "available" ? { kind: "employment-record-number", number: employment.value.emplRecord } : undefined };
}

const records: WorkflowRecordsDeclaration = { subject: recordsSubject };

export const registration = deepFreeze({
  records,
  definition: separationsWorkflow,
  loadStore: async () => (await import("./task-registry.js")).separationsStore,
  proofs: [
    defineStepProof(separationsWorkflow, separationsKronosTimecardDefinition),
    defineStepProof(separationsWorkflow, separationsKualiReadDefinition),
    defineStepProof(separationsWorkflow, separationsIdentityCheckDefinition),
    defineStepProof(separationsWorkflow, separationsUcpathTerminationDefinition),
    defineStepProof(separationsWorkflow, separationsKualiFinalizationDefinition),
    defineStepProof(separationsWorkflow, separationsReferenceCheckDefinition),
  ],
} as const);
