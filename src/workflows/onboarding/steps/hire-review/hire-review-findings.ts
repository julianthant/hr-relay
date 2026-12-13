import type { OnboardingInput } from "../../../../models/workflows/onboarding/input.js";
import { OnboardingWriteApprovalSchema, ONBOARDING_WRITE_REVIEW_GATE } from "../../../../models/workflows/onboarding/read-write-plan.js";
import { UcpathReadHireFindings } from "../../../../models/systems/ucpath/read-hire-findings.js";
import type { WorkflowAuthor } from "../../../../workflow-kit/workflow-definition.js";
import { defineStepEntries } from "../../../../workflow-kit/workflow-definition.js";
import type { buildCrmData } from "../crm-data/step.js";
import type { buildUcpathSearch } from "../ucpath-search/step.js";
import type { buildI9Search } from "../i9-search/step.js";
import { HIRE_REVIEW_STEP } from "./hire-review-display.js";

const reviewEntries = defineStepEntries(HIRE_REVIEW_STEP);

export function buildHireReview(author: WorkflowAuthor<typeof OnboardingInput>, crm: ReturnType<typeof buildCrmData>,
  ucpath: ReturnType<typeof buildUcpathSearch>, i9: ReturnType<typeof buildI9Search>) {
  const findings = author.task(reviewEntries.task("hire-findings", UcpathReadHireFindings, { replay: "always-rerun" }), [crm.plan, ucpath.subject, i9.lookup], ({ outputs }) => ({
    employee: outputs["hire-plan"].employee, expectedName: `${outputs["hire-plan"].employee.firstName} ${outputs["hire-plan"].employee.lastName}`,
  }));
  const approval = author.gate({ step: HIRE_REVIEW_STEP, id: ONBOARDING_WRITE_REVIEW_GATE, label: "Review transactions and approve the hire path",
    result: OnboardingWriteApprovalSchema, statusKey: "awaitingHireReview",
    when: { kind: "is-absent", of: { from: "node", nodeId: "hire-subject", path: "matchedBy" } } }, [crm.plan, ucpath.matches, ucpath.subject, i9.lookup, findings]);
  return { findings, approval, steps: [[HIRE_REVIEW_STEP, [findings, approval]]] as const };
}
