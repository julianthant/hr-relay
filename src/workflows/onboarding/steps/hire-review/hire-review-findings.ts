import type { OnboardingInput } from "../../../../models/workflows/onboarding/input.js";
import { OnboardingWriteApprovalSchema, ONBOARDING_WRITE_REVIEW_GATE } from "../../../../models/workflows/onboarding/read-write-plan.js";
import { UcpathReadHireFindings } from "../../../../models/systems/ucpath/read-hire-findings.js";
import { OnboardingReadOtherHires } from "../../../../models/workflows/onboarding/read-other-hires.js";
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
  const others = author.task(reviewEntries.task("other-hires", OnboardingReadOtherHires, { replay: "always-rerun" }), [crm.plan, ucpath.matches, ucpath.subject, findings], ({ outputs }) => ({
    employee: outputs["hire-plan"].employee, match: outputs["ucpath-source"], subject: outputs["hire-subject"], findings: outputs["hire-findings"],
  }));
  const approval = author.gate({ step: HIRE_REVIEW_STEP, id: ONBOARDING_WRITE_REVIEW_GATE, label: "Review transactions and approve the hire path",
    result: OnboardingWriteApprovalSchema, statusKey: "awaitingHireReview",
    when: { kind: "equals", of: { from: "node", nodeId: "other-hires", path: "review" }, value: "required" } }, [crm.plan, ucpath.matches, ucpath.subject, i9.lookup, findings, others]);
  return { findings, approval, steps: [[HIRE_REVIEW_STEP, [findings, others, approval]]] as const };
}
