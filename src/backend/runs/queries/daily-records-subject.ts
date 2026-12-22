import { z } from "zod";
import { ocrRecordName } from "../../../models/ocr/review.js";
import type { RunResultRecord } from "../../../models/run/result.js";
import { deriveCanonicalPerson } from "../../../rules/runs/summary-derivation.js";
import type { DailyRecord } from "../../../models/dashboard/daily-records.js";
import type { RunRecord } from "../../../models/run/record.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { PersonLookupResultSchema } from "../../../models/workflows/person-lookup/result.js";
import { VerifyIdentityApprovalOutputSchema } from "../../../models/workflows/separations/verify-identity-approval.js";
import { MatchActiveEmploymentOutputSchema } from "../../../models/workflows/separations/match-active-employment.js";
import { SeparationsResultSchema } from "../../../models/workflows/separations/result.js";
import { HireWriteResultSchema } from "../../../models/workflows/onboarding/result.js";
import { WorkStudyInput } from "../../../models/workflows/work-study/input.js";
import { WorkStudyResultSchema } from "../../../models/workflows/work-study/result.js";
import { WorkStudyPlanSchema } from "../../../models/workflows/work-study/read-transaction-plan.js";
import { EmergencyContactMemberInputSchema } from "../../../models/workflows/emergency-contact-member/input.js";
import { OnbaseWorkflowCanonicalInputSchema } from "../../../models/workflows/onbase/input.js";
import { ReadRetentionRow } from "../../../models/workflows/i9-check/read-retention-row.js";
import { EidSchema } from "../../../rules/identity/ids.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";

const jobNumber = z.string().regex(/^\d{1,16}$/u);
const nameText = z.string().trim().min(1).max(160);
const separationsInputEid = z.object({ operatorEmployeeId: EidSchema });
const parsedValue = <T>(schema: z.ZodType<T>, value: unknown) => {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

type Subject = {
  eid?: string | null | undefined;
  name?: string | null | undefined;
  job?: string | undefined;
  document?: DailyRecord["document"] | undefined;
  unavailableReason?: DailyRecord["unavailableReason"] | undefined;
};

function checkpointOutput<T>(schema: z.ZodType<T>) {
  return { schema, hash: deriveSchemaHash(schema, "output") };
}

const approvalOutput = checkpointOutput(VerifyIdentityApprovalOutputSchema);
const employmentOutput = checkpointOutput(MatchActiveEmploymentOutputSchema);
const workStudyPlan = checkpointOutput(WorkStudyPlanSchema);
type CheckpointRead<T> = { state: "available"; value: T } | { state: "absent" } | { state: "older-format" };
type ReadCheckpoint = <T>(node: string, output: ReturnType<typeof checkpointOutput<T>>) => CheckpointRead<T>;

function checkpointValue<T>(read: CheckpointRead<T>): T | undefined {
  return read.state === "available" ? read.value : undefined;
}

function olderSeparationSubject(input: unknown): Subject {
  const eid = parsedValue(separationsInputEid, input)?.operatorEmployeeId;
  return eid === undefined ? { unavailableReason: "older-evidence-format" } : { eid };
}

function separationSubject(run: RunRecord, result: RunResultRecord | undefined, checkpoint: ReadCheckpoint): Subject {
  const person = deriveCanonicalPerson(run, result ?? null);
  const output = person.state === "available" ? parsedValue(SeparationsResultSchema, result?.result.value) : undefined;
  if (output !== undefined) {
    return { eid: person.state === "available" ? person.identity : output.approved.emplId,
      name: output.approved.ucpathName, job: output.employment.emplRecord };
  }
  const approval = checkpoint("approval", approvalOutput);
  if (approval.state === "older-format") return olderSeparationSubject(run.input.parsed.value);
  const approved = checkpointValue(approval)?.approved;
  if (approved === undefined) return person.state === "available" ? { eid: person.identity } : {};
  const employment = checkpointValue(checkpoint("employment", employmentOutput));
  return { eid: person.state === "available" ? person.identity : approved.emplId,
    name: approved.ucpathName, job: employment?.emplRecord };
}

function workStudySubject(input: unknown, value: unknown, checkpoint: ReadCheckpoint): Subject {
  const output = parsedValue(WorkStudyResultSchema, value)?.plan;
  const stored = output === undefined ? checkpoint("transaction-plan", workStudyPlan) : undefined;
  const plan = output ?? (stored?.state === "available" ? stored.value : undefined);
  const eid = plan?.emplId ?? parsedValue(WorkStudyInput, input)?.emplId;
  return {
    eid, name: plan?.name, job: plan?.current.positionNumber,
    unavailableReason: stored?.state === "older-format" && eid === undefined ? "older-evidence-format" : undefined,
  };
}

function completedSubject(workflow: string, result: unknown): Subject {
  if (workflow === "person-lookup") {
    const status = parsedValue(PersonLookupResultSchema, result)?.activeStatus;
    return status?.ucpathSelection === "resolved" ? { eid: status.details.eid, name: status.details.name } : {};
  }
  if (workflow === "i9-check") {
    const identity = parsedValue(ReadRetentionRow.output, result)?.identity;
    return identity?.status === "found" ? { eid: identity.eid, name: identity.name } : {};
  }
  const hireWrite = parsedValue(HireWriteResultSchema, result)?.hireWrite;
  return hireWrite?.state === "verified" ? { eid: hireWrite.receipt.emplId, name: hireWrite.receipt.displayedName } : {};
}

function sourcePageLabel(page: number | null | undefined) {
  return page == null ? null : `Emergency Contact · page ${String(page)}`;
}

function documentSubject(workflow: string, input: unknown): Subject {
  if (workflow === "onbase" || workflow === "onbase-import-document") {
    const filing = parsedValue(OnbaseWorkflowCanonicalInputSchema, input);
    return { eid: filing?.ucpathId, name: filing?.referenceName, document: sourcePageLabel(filing?.sourcePage) };
  }
  const record = parsedValue(EmergencyContactMemberInputSchema, input);
  return { eid: record?.record.assertedEid, name: record === undefined ? null : ocrRecordName(record.record.fields), document: sourcePageLabel(record?.sourcePage) };
}

function workflowSubject(run: RunRecord, result: RunResultRecord | undefined, checkpoint: ReadCheckpoint): Subject {
  const { workflow } = run.envelope;
  const input = run.input.parsed.value;
  const value = result?.result.value;
  switch (workflow) {
    case "separations": return separationSubject(run, result, checkpoint);
    case "emergency-contact-member":
    case "onbase-import-document":
    case "onbase": return documentSubject(workflow, input);
    case "work-study": return workStudySubject(input, value, checkpoint);
    case "person-lookup":
    case "i9-check":
    case "onboarding": return completedSubject(workflow, value);
    default: return {};
  }
}

type SubjectCheckpoints = Pick<AuthorityRepositories["runCheckpoints"], "listByRunAttempt">;
type StoredCheckpoint = ReturnType<SubjectCheckpoints["listByRunAttempt"]>[number];

function assertBoundCheckpoint(run: RunRecord, row: StoredCheckpoint) {
  const { workflow, itemId, runId, attempt, descriptorVersion, contractFingerprint } = run.envelope;
  if (row.runId !== runId || row.workflowId !== workflow || row.itemId !== itemId
    || row.attempt !== attempt || row.descriptorVersion !== descriptorVersion
    || row.contractFingerprint !== contractFingerprint) {
    throw new Error("daily-records-checkpoint-identity-mismatch");
  }
}

export function dailyRecordSubject(run: RunRecord, result: RunResultRecord | undefined, checkpoints: SubjectCheckpoints) {
  const { workflow, itemId, runId, attempt } = run.envelope;
  let records: ReturnType<SubjectCheckpoints["listByRunAttempt"]> | undefined;
  const checkpoint: ReadCheckpoint = (nodeId, { schema, hash }) => {
    if (records === undefined) {
      records = checkpoints.listByRunAttempt(workflow, itemId, runId, attempt)
        .filter(row => row.claimGeneration <= run.claimGeneration);
      for (const row of records) assertBoundCheckpoint(run, row);
    }
    const row = records.findLast(candidate => candidate.nodeId === nodeId);
    if (row === undefined) return { state: "absent" };
    if (row.output.schemaHash !== hash) return { state: "older-format" };
    const parsed = parsedValue(schema, row.output.value);
    if (parsed === undefined) throw new Error("daily-records-checkpoint-output-unreadable");
    return { state: "available", value: parsed };
  };
  const protectedSubject = retainedRunProtectedBindings(run).some(({ inputPath }) => inputPath !== "timekeeperName");
  const subject = protectedSubject ? {} : workflowSubject(run, result, checkpoint);
  const eid = parsedValue(EidSchema, subject.eid);
  return {
    protectedSubject,
    eid,
    name: parsedValue(nameText, subject.name),
    job: parsedValue(jobNumber, subject.job) ?? null,
    document: subject.document ?? null,
    unavailableReason: eid === undefined ? subject.unavailableReason : undefined,
  };
}
