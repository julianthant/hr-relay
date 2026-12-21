import { dateEvidence } from "../../../../rules/work-study/eligibility.js";
import { AssignmentSchema, DATE_REVIEW, WorkStudyDateDecision } from "../../../../models/systems/ucpath/read-work-study-assignment.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import { hireReviewCheckpoint } from "./hire-review.js";

export function isWorkStudyDateGate(gateId: string): boolean {
  return gateId === DATE_REVIEW;
}

function verifiedCorrection(deps: RunDetailQueryDeps, authority: RunRecord) {
  const job = hireReviewCheckpoint(deps, authority, "active-status", { schema: AssignmentSchema, ownAttempt: true });
  return job?.correction ? job : undefined;
}

export function workStudyDateDetail(deps: RunDetailQueryDeps, authority: RunRecord): Pick<RunDecisionWire, "title" | "context" | "strip"> | undefined {
  const job = verifiedCorrection(deps, authority);
  if (job === undefined) return undefined;
  return { title: "Use the verified hire date?",
    context: "PayPath rejected the requested date before submission. Cancel to stop without filing.",
    strip: { label: "Effective date", value: job.requestedDate, outcome: job.hireDate } };
}

export function workStudyDateResult(deps: RunDetailQueryDeps, authority: RunRecord) {
  const job = verifiedCorrection(deps, authority);
  if (job === undefined) return undefined;
  return { schemaHash: deriveSchemaHash(WorkStudyDateDecision, "output"), value: { decision: "continue" as const, evidenceDigest: dateEvidence(job) } };
}
