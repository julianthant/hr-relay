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
import { WorkStudyResultSchema } from "../../../models/workflows/work-study/result.js";
import { WorkStudyPlanSchema } from "../../../models/workflows/work-study/read-transaction-plan.js";
import { EmergencyContactMemberInputSchema } from "../../../models/workflows/emergency-contact-member/input.js";
import { OnbaseWorkflowCanonicalInputSchema } from "../../../models/workflows/onbase/input.js";
import { ReadRetentionRow } from "../../../models/workflows/i9-check/read-retention-row.js";
import { EidSchema } from "../../../rules/identity/ids.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";

const jobNumber = z.string().regex(/^\d{1,16}$/u);
const nameText = z.string().trim().min(1).max(160);
const parsedValue = <T>(schema: z.ZodType<T>, value: unknown) => {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

type Subject = { eid?: string | null | undefined; name?: string | null | undefined; job?: string | undefined; document?: DailyRecord["document"] | undefined };

function checkpointOutput<T>(schema: z.ZodType<T>) {
  return { schema, hash: deriveSchemaHash(schema, "output") };
}

const approvalOutput = checkpointOutput(VerifyIdentityApprovalOutputSchema);
const employmentOutput = checkpointOutput(MatchActiveEmploymentOutputSchema);
const workStudyPlan = checkpointOutput(WorkStudyPlanSchema);
type ReadCheckpoint = <T>(node: string, output: ReturnType<typeof checkpointOutput<T>>) => T | undefined;

function separationSubject(run: RunRecord, result: RunResultRecord | undefined, checkpoint: ReadCheckpoint): Subject {
  const person = deriveCanonicalPerson(run, result ?? null);
  const output = person.state === "available" ? parsedValue(SeparationsResultSchema, result?.result.value) : undefined;
  const approved = output?.approved ?? checkpoint("approval", approvalOutput)?.approved;
  return { eid: person.state === "available" ? person.identity : approved?.emplId,
    name: approved?.ucpathName,
    job: approved === undefined ? undefined : output?.employment.emplRecord ?? checkpoint("employment", employmentOutput)?.emplRecord };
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
    return { eid: filing?.ucpathId, document: sourcePageLabel(filing?.sourcePage) };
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
    case "work-study": {
      const plan = parsedValue(WorkStudyResultSchema, value)?.plan ?? checkpoint("transaction-plan", workStudyPlan);
      return { eid: plan?.emplId, name: plan?.name, job: plan?.current.positionNumber };
    }
    case "person-lookup":
    case "i9-check":
    case "onboarding": return completedSubject(workflow, value);
    default: return {};
  }
}

type SubjectCheckpoints = Pick<AuthorityRepositories["runCheckpoints"], "listByRunAttempt">;

export function dailyRecordSubject(run: RunRecord, result: RunResultRecord | undefined, checkpoints: SubjectCheckpoints) {
  const { workflow, itemId, runId, attempt, descriptorVersion, contractFingerprint } = run.envelope;
  let records: ReturnType<SubjectCheckpoints["listByRunAttempt"]> | undefined;
  const checkpoint: ReadCheckpoint = (nodeId, { schema, hash }) => {
    records ??= checkpoints.listByRunAttempt(workflow, itemId, runId, attempt);
    const row = records.findLast(row => row.nodeId === nodeId && row.claimGeneration <= run.claimGeneration);
    if (row === undefined || row.runId !== runId || row.workflowId !== workflow || row.itemId !== itemId
      || row.attempt !== attempt || row.descriptorVersion !== descriptorVersion || row.contractFingerprint !== contractFingerprint
      || row.output.schemaHash !== hash) return undefined;
    return parsedValue(schema, row.output.value);
  };
  const protectedSubject = retainedRunProtectedBindings(run).some(({ inputPath }) => inputPath !== "timekeeperName");
  const subject = protectedSubject ? {} : workflowSubject(run, result, checkpoint);
  return {
    protectedSubject,
    eid: parsedValue(EidSchema, subject.eid),
    name: parsedValue(nameText, subject.name),
    job: parsedValue(jobNumber, subject.job) ?? null,
    document: subject.document ?? null,
  };
}
