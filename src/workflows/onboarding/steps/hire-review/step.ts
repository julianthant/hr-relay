import type { OnboardingInput } from "../../../../models/workflows/onboarding/input.js";
import { ONBOARDING_WRITE_REVIEW_GATE } from "../../../../models/workflows/onboarding/read-write-plan.js";
import { HireWriteResultSchema } from "../../../../models/workflows/onboarding/result.js";
import type { WorkflowAuthor, WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineStep, inheritStepProof } from "../../../../workflow-kit/workflow-definition.js";
import { deriveHireResult } from "../../../../rules/onboarding/hire-result.js";
import { buildCrmData } from "../crm-data/step.js";
import { buildUcpathSearch } from "../ucpath-search/step.js";
import { buildI9Search } from "../i9-search/step.js";
import { HIRE_REVIEW_STEP, MASTER_RESULTS_STEP } from "./hire-review-display.js";
import { buildHireReview } from "./hire-review-findings.js";
import { I9_CREATION_STEP } from "./hire-review-i9-display.js";
import { buildI9Writes } from "./hire-review-i9-writes.js";
import { UCPATH_HIRE_STEP } from "./hire-review-ucpath-display.js";
import { buildUcpathWrites } from "./hire-review-ucpath-writes.js";

export { HIRE_REVIEW_MANUAL, MASTER_RESULTS_MANUAL } from "./hire-review-display.js";
export { I9_CREATION_MANUAL } from "./hire-review-i9-display.js";
export { UCPATH_HIRE_MANUAL } from "./hire-review-ucpath-display.js";
export { buildHireReview };

type HireWriteInputs = Readonly<{
  crm: ReturnType<typeof buildCrmData>;
  ucpath: ReturnType<typeof buildUcpathSearch>;
  i9: ReturnType<typeof buildI9Search>;
  reviewed: ReturnType<typeof buildHireReview>;
}>;

export function buildHireWrites(author: WorkflowAuthor<typeof OnboardingInput>, { crm, ucpath, i9, reviewed }: HireWriteInputs) {
  const sources = { author, crm, ucpath, i9, reviewed };
  const i9Writes = buildI9Writes(sources);
  const { plan, route, notRequired, profile, remote } = i9Writes;
  const { hire, receipt, master, concurrentHire, concurrentReceipt, concurrentMaster } = buildUcpathWrites(sources, i9Writes);
  const { approval } = reviewed;
  return { steps: [[I9_CREATION_STEP, [plan, route, notRequired, profile, remote]],
    [UCPATH_HIRE_STEP, [hire, receipt, concurrentHire, concurrentReceipt]], [MASTER_RESULTS_STEP, [master, concurrentMaster]]] as const,
  result: author.result(HireWriteResultSchema, [crm.plan, plan, approval, hire, receipt, remote, master, concurrentHire, concurrentReceipt, concurrentMaster],
    ({ outputs }) => deriveHireResult(outputs, { i9: I9_CREATION_STEP.key, hire: UCPATH_HIRE_STEP.key, roster: MASTER_RESULTS_STEP.key })) };
}

const HIRE_WRITE_NODE_PURPOSES = [
  { nodeId: "hire-findings", purpose: "Read complete UCPath transaction findings before approving any external write." },
  { nodeId: "other-hires", purpose: "Find the person's other UCPath hire transactions for the review." },
  { nodeId: ONBOARDING_WRITE_REVIEW_GATE, purpose: "Have the operator review findings and choose a new hire or a confirmed or operator-chosen existing EID." },
  { nodeId: "write-plan", purpose: "Refuse incomplete or conflicting evidence and bind the chosen path to this roster row." },
  { nodeId: "i9-route", purpose: "Run I-9 writes only for the reviewed new-hire path." },
  { nodeId: "i9-profile-plan", purpose: "Retain the explicit I-9 not-required state for a confirmed existing person." },
  { nodeId: "i9-profile-save", purpose: "Fill and independently verify one I-9 profile save through its own fence." },
  { nodeId: "i9-remote-create", purpose: "Create or reuse the exact profile's remote I-9 record for the hire date." },
  { nodeId: "hire-create", purpose: "Stage the entire reviewed wizard and file one independently verified hire transaction." },
  { nodeId: "hire-receipt", purpose: "Read the exact filed T-number and current status again before filling master cells." },
  { nodeId: "concurrent-hire-create", purpose: "File the reviewed existing person's concurrent hire without an I-9 creation or Tracker profile fill." },
  { nodeId: "concurrent-hire-receipt", purpose: "Read the concurrent hire's exact T-number and current approval status again." },
  { nodeId: "concurrent-master-results", purpose: "Fill only verified concurrent-hire results through the captured master reference." },
  { nodeId: "master-results", purpose: "Write verified result cells through the run-bound master reference and retain ownership/refusal receipts." },
] as const;

function buildHireWritesProof(author: WorkflowAuthor<typeof OnboardingInput>) {
  const crm = buildCrmData(author), ucpath = buildUcpathSearch(author, crm), i9 = buildI9Search(author, crm, ucpath);
  const reviewed = buildHireReview(author, crm, ucpath, i9), writes = buildHireWrites(author, { crm, ucpath, i9, reviewed });
  return { steps: [...crm.steps, ...ucpath.steps, ...i9.steps, ...reviewed.steps, ...writes.steps], result: writes.result };
}

export const onboardingHireWritesDefinition = defineStep({
  group: HIRE_REVIEW_STEP, build: buildHireWrites,
  nodePurposes: HIRE_WRITE_NODE_PURPOSES,
  proof: { id: "onboarding-hire-writes", order: 18,
    build: (parent: WorkflowDefinition<typeof OnboardingInput>) => ({ ...inheritStepProof(parent), code: "onhw", label: "Onboarding writes", summary: parent.summary,
      steps: buildHireWritesProof,
    }),
  },
});
