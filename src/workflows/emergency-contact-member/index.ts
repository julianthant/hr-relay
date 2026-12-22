import { z } from "zod";
import { UcpathReadEmergencyContacts } from "../../models/systems/ucpath/read-emergency-contacts.js";
import type { RunRecord } from "../../models/run/record.js";
import { emergencyContactPageLabel } from "../../models/dashboard/daily-records.js";
import { AdmittedRecordSchema } from "../../models/ocr/extraction.js";
import { ocrRecordName } from "../../models/ocr/review.js";
import { PlanApprovedEmergencyContact } from "../../models/workflows/emergency-contact-member/read-contact-plan.js";
import { EidSchema, RunIdSchema, StableRecordIdSchema } from "../../rules/identity/ids.js";
import type { ReadRecordsCheckpoint, RecordsSubject, WorkflowRecordsDeclaration } from "../../workflow-kit/records-declaration.js";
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

function contactLookup(run: RunRecord, checkpoint: ReadRecordsCheckpoint, eid: string): boolean {
  if (run.envelope.stepOmissions?.some(entry => entry.step === "contact-plan")) return false;
  const contacts = checkpoint("read-contacts", UcpathReadEmergencyContacts.output);
  if (contacts.state === "available") return contacts.value.contacts.emplId === eid;
  const plan = checkpoint("contact-plan", PlanApprovedEmergencyContact.output);
  return plan.state === "available" && plan.value.target.emplId === eid;
}

function recordsSubject(run: RunRecord, checkpoint: ReadRecordsCheckpoint, verifiedIdentity: (eid: string) => boolean): RecordsSubject {
  const member = readRetainedEmergencyContactMember(run.input.parsed.value);
  if (member === undefined) return { unavailableReason: "older-evidence-format" };
  const { assertedEid } = member.record;
  const eid = parsedValue(EidSchema, assertedEid);
  const verified = eid !== undefined && (contactLookup(run, checkpoint, eid) || verifiedIdentity(eid));
  const fields = parsedValue(AdmittedRecordSchema, member.record.fields);
  return { eid: verified ? eid : undefined, name: fields === undefined ? null : ocrRecordName(fields),
    document: emergencyContactPageLabel(parsedValue(sourcePageNumber, member.sourcePage)),
    unavailableReason: eid === undefined && assertedEid != null ? "older-evidence-format" : verified ? undefined : "identity-not-verified" };
}

const records: WorkflowRecordsDeclaration = {
  subject: (run, _result, checkpoint, verifiedIdentity) => recordsSubject(run, checkpoint, verifiedIdentity),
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
