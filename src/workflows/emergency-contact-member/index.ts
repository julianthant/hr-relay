import { z } from "zod";
import { emergencyContactPageLabel } from "../../models/dashboard/daily-records.js";
import { AdmittedRecordSchema } from "../../models/ocr/extraction.js";
import { ocrRecordName } from "../../models/ocr/review.js";
import { EidSchema, RunIdSchema, StableRecordIdSchema } from "../../rules/identity/ids.js";
import type { RecordsSubject, WorkflowRecordsDeclaration } from "../../workflow-kit/records-declaration.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { emergencyContactMemberWorkflow } from "./workflow.js";
import { contactPlanDefinition } from "./steps/contact-plan/step.js";
import { contactPreviewDefinition } from "./steps/contact-preview/step.js";
import { onbaseFilingDefinition } from "./steps/onbase-filing/step.js";
import { emergencyContactMemberReferenceCheckDefinition } from "./steps/reference-check/step.js";

const retainedMemberInput = z.object({
  approval: z.object({ sourceRunId: RunIdSchema }),
  record: z.object({
    recordId: StableRecordIdSchema,
    assertedEid: z.unknown().optional(),
    fields: z.unknown().optional(),
  }),
  sourcePage: z.unknown().optional(),
});
const sourcePageNumber = z.number().int().positive();

function parsedValue<Value>(schema: z.ZodType<Value>, value: unknown) {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function readRetainedEmergencyContactMember(input: unknown) {
  return parsedValue(retainedMemberInput, input);
}

function recordsSubject(input: unknown): RecordsSubject {
  const member = readRetainedEmergencyContactMember(input);
  if (member === undefined) return { unavailableReason: "older-evidence-format" };
  const { assertedEid } = member.record;
  const eid = parsedValue(EidSchema, assertedEid);
  const fields = parsedValue(AdmittedRecordSchema, member.record.fields);
  return { eid, name: fields === undefined ? null : ocrRecordName(fields),
    document: emergencyContactPageLabel(parsedValue(sourcePageNumber, member.sourcePage)),
    unavailableReason: eid === undefined && assertedEid != null ? "older-evidence-format" : undefined };
}

const records: WorkflowRecordsDeclaration = {
  subject: run => recordsSubject(run.input.parsed.value),
  members: [{ workflow: "onbase", edge: "onbase-filing", group: "emergency-contact" }],
  representedRecord: input => {
    const member = readRetainedEmergencyContactMember(input);
    return member === undefined ? undefined : { runId: member.approval.sourceRunId, recordId: member.record.recordId };
  },
};

export const registration = deepFreeze({
  records,
  definition: emergencyContactMemberWorkflow,
  duoLoadDiagnostics: true,
  loadStore: async () => (await import("./task-registry.js")).emergencyContactMemberStore,
  proofs: [
    defineStepProof(emergencyContactMemberWorkflow, contactPlanDefinition),
    defineStepProof(emergencyContactMemberWorkflow, contactPreviewDefinition),
    defineStepProof(emergencyContactMemberWorkflow, onbaseFilingDefinition),
    defineStepProof(emergencyContactMemberWorkflow, emergencyContactMemberReferenceCheckDefinition),
  ],
} as const);
