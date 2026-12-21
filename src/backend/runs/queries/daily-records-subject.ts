import { z } from "zod";
import { ocrRecordName } from "../../../models/ocr/review.js";
import type { RunRecord } from "../../../models/run/record.js";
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

const documentNumber = z.string().regex(/^\d{1,24}$/u);
const jobNumber = z.string().regex(/^\d{1,16}$/u);
const nameText = z.string().trim().min(1).max(160);
const parsedValue = <T>(schema: z.ZodType<T>, value: unknown) => {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};
const separationInput = z.object({ documentNumber });

type Subject = { eid?: string | null | undefined; name?: string | null | undefined; job?: string | undefined; document?: string | undefined };

function separationSubject(input: unknown, result: unknown, checkpoint: (node: string) => unknown): Subject {
  const output = parsedValue(SeparationsResultSchema, result);
  const identity = output?.approved ?? parsedValue(VerifyIdentityApprovalOutputSchema, checkpoint("approval"))?.approved;
  return { eid: identity?.emplId, name: identity?.ucpathName,
    job: output?.employment.emplRecord ?? parsedValue(MatchActiveEmploymentOutputSchema, checkpoint("employment"))?.emplRecord,
    document: output?.documentNumber ?? parsedValue(separationInput, input)?.documentNumber };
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

function documentSubject(workflow: string, input: unknown): Subject {
  if (workflow === "onbase") {
    const filing = parsedValue(OnbaseWorkflowCanonicalInputSchema, input);
    return { eid: filing?.ucpathId, document: filing?.document.id };
  }
  const record = parsedValue(EmergencyContactMemberInputSchema, input);
  return { eid: record?.record.assertedEid, name: record === undefined ? null : ocrRecordName(record.record.fields), document: record?.document.id };
}

function workflowSubject(workflow: string, input: unknown, result: unknown, checkpoint: (node: string) => unknown): Subject {
  switch (workflow) {
    case "separations": return separationSubject(input, result, checkpoint);
    case "emergency-contact-member":
    case "onbase": return documentSubject(workflow, input);
    case "work-study": {
      const plan = parsedValue(WorkStudyResultSchema, result)?.plan ?? parsedValue(WorkStudyPlanSchema, checkpoint("transaction-plan"));
      return { eid: plan?.emplId, name: plan?.name, job: plan?.current.positionNumber };
    }
    case "person-lookup":
    case "i9-check":
    case "onboarding": return completedSubject(workflow, result);
    default: return {};
  }
}

export function dailyRecordSubject(run: RunRecord, result: unknown, checkpoints: Pick<AuthorityRepositories["runCheckpoints"], "latest">) {
  const { workflow, itemId, runId, attempt } = run.envelope;
  const checkpoint = (nodeId: string) => {
    const record = checkpoints.latest(workflow, itemId, nodeId, runId);
    return record?.attempt === attempt ? record.output.value : undefined;
  };
  const subject = workflowSubject(workflow, run.input.parsed.value, result, checkpoint);
  const protectedSubject = retainedRunProtectedBindings(run).some(({ inputPath }) => inputPath !== "timekeeperName");
  return {
    protectedSubject,
    eid: protectedSubject ? undefined : parsedValue(EidSchema, subject.eid),
    name: protectedSubject ? undefined : parsedValue(nameText, subject.name),
    job: protectedSubject ? null : parsedValue(jobNumber, subject.job) ?? null,
    document: protectedSubject ? null : workflow === "onbase" || workflow === "emergency-contact-member"
      ? subject.document ?? null : parsedValue(documentNumber, subject.document) ?? null,
  };
}
