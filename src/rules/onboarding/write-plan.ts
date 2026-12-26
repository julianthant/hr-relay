import { hireReviewChoices, matchHireSubject } from "./match-hire-subject.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import type { z } from "zod";
import { OnboardingReadWritePlan, OnboardingWritePlanSchema } from "../../models/workflows/onboarding/read-write-plan.js";
import { UcpathHireQuerySchema } from "../../models/ui/ucpath-hire.js";
import { I9ProfileTargetSchema } from "../../models/ui/i9-creation.js";
import { CatalogedError } from "../../models/failures/cataloged-error.js";
import { UNREVIEWED_TRANSACTION } from "../../models/task/competing-write.js";
import { ucpathHireVerdict } from "../ucpath/hire-verdict.js";

type WriteInput = z.output<typeof OnboardingReadWritePlan.input>;

function hireApproval({ subject, approval: reviewed }: WriteInput) {
  const settled = subject.state === "existing-person" && subject.matchedBy === "name-dob-ssn" ? subject.person : undefined;
  if (settled !== undefined && reviewed !== undefined && reviewed.transactionIds === undefined) throw new Error("hire-review-answer-unexpected");
  const approval = reviewed ?? (settled === undefined ? undefined : { decision: "existing-person" as const, emplId: settled.emplId, confirmedBy: "person-org" as const, transactionIds: undefined });
  if (approval === undefined) throw new Error("hire-review-answer-missing");
  return approval;
}

function approvedPerson(approval: ReturnType<typeof hireApproval>, choices: ReturnType<typeof hireReviewChoices>, match: WriteInput["match"]) {
  const sorted = (eids: readonly string[]) => JSON.stringify([...eids].sort());
  if (approval.decision === "new-hire" && (!choices.newHire || sorted(approval.ruledOut) !== sorted(match.hits.map(hit => hit.emplId)))) {
    throw new Error("new-hire-choice-has-existing-or-unresolved-identity");
  }
  const person = approval.decision === "existing-person"
    ? choices.existing.find(entry => entry.emplId === approval.emplId && entry.confirmedBy === approval.confirmedBy) : undefined;
  if (approval.decision === "existing-person" && person === undefined) throw new Error("existing-hire-choice-not-independently-confirmed");
  return person;
}

function approvedHire(data: WriteInput) {
  const { mode, plan, subject, match, lookup } = data;
  const employee = plan.employee;
  const classified = matchHireSubject({ mode, firstName: employee.firstName, lastName: employee.lastName, ssnSearched: employee.ssn !== null, match });
  if (canonicalJsonStringify(classified) !== canonicalJsonStringify(subject)) throw new Error("hire-subject-source-disagrees");
  const choices = hireReviewChoices(mode, match, employee);
  const approval = hireApproval(data);
  if (choices.newHire ? lookup.state !== "checked" : lookup.state !== "not-required" || lookup.subjectState !== subject.state) throw new Error("i9-skip-source-disagrees");
  const person = approvedPerson(approval, choices, match);
  const hire = UcpathHireQuerySchema.parse({ mode: approval.decision === "new-hire" ? "new-hire" : "rehire", employee,
    expectedName: person?.name ?? `${employee.firstName} ${employee.lastName}`, emplId: person?.emplId ?? null,
    ...approval.transactionIds === undefined ? {} : { reviewedTransactionIds: approval.transactionIds } });
  return { hire, person };
}

function linksFiledHire(lookup: WriteInput["lookup"], profileId: string | null): boolean {
  return lookup.state === "checked" && "profileId" in lookup.result && lookup.result.profileId !== undefined && lookup.result.profileId === profileId;
}

function verifyHire(hire: z.output<typeof UcpathHireQuerySchema>, { lookup, findings }: WriteInput) {
  if (hire.mode === "new-hire" && (lookup.state !== "checked" || lookup.result.i9Status === "unable-to-access")) throw new Error("i9-lookup-unverified");
  const existing = ucpathHireVerdict(hire, findings);
  if (existing.state === "unknown" && existing.reason === UNREVIEWED_TRANSACTION) {
    throw new CatalogedError("TRANSACTION_NOT_REVIEWED", { disposition: "refused", retryable: false, wireText: "catalog" });
  }
  if (existing.state === "unknown" || existing.state === "ambiguous") throw new Error("hire-findings-unresolved");
  if (existing.state !== "present") return;
  if (hire.mode === "new-hire" && !linksFiledHire(lookup, existing.proof.profileId)) throw new Error("filed-hire-profile-link-unverified");
  if (hire.mode === "rehire" && existing.proof.profileId !== null) throw new Error("concurrent-hire-profile-link-unexpected");
}

export function readOnboardingWritePlan(raw: z.input<typeof OnboardingReadWritePlan.input>) {
  const data = OnboardingReadWritePlan.input.parse(raw);
  const { plan } = data;
  const employee = plan.employee;
  const { hire, person } = approvedHire(data);
  verifyHire(hire, data);
  const recruitment = employee.recruitmentNumber || "N/A";
  const comments = hire.mode === "rehire"
    ? `Concurrent Hire as Dining Student Effective ${employee.effectiveDate}. PCN ${employee.positionNumber}. Job number #${recruitment}.`
    : `New Dining Student Hire Effective ${employee.effectiveDate}. Job number #${recruitment}.`
      + (employee.ssn === null ? " EE does not have an SSN yet, we will add it as soon as it is provided." : "");
  const i9 = hire.mode === "rehire" ? null : I9ProfileTargetSchema.parse({ firstName: employee.firstName, lastName: employee.lastName,
    middleName: employee.middleName, ssn: employee.ssn, dob: employee.dob, email: employee.email, departmentNumber: employee.departmentNumber,
    expectedName: `${employee.firstName} ${employee.lastName}` });
  return OnboardingWritePlanSchema.parse({ roster: plan.roster, hire, i9, comments,
    subject: person === undefined ? { state: "new-hire", candidateEids: [] } : { state: "existing-person", person: { emplId: person.emplId, name: person.name } } });
}
