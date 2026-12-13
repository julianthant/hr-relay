import { STANDARD_WORKFLOW_ACTIONS } from "../../../../models/workflow/presentation.js";
import { noSeparationWritePlan } from "../../../../rules/separations/index.js";
import type { StepProofSpec, WorkflowAuthor } from "../../../../workflow-kit/workflow-definition.js";
import { SeparationsIdentityCheckCanonicalInput, SeparationsIdentityCheckInput, SeparationsIdentityCheckResultSchema } from "./identity-check-input.js";
import {
  APPROVAL_NODE,
  COMPARISON_NODE,
  GATE_NODE,
  IDENTITY_CHECK_STEP,
  IDENTITY_REVIEW_STEP,
  JOB_SUMMARY_NODE,
  NAME_SEARCH_NODE,
} from "./identity-check-keys.js";
import { approvalNode, comparisonNode, employeeIdSearchNode, identityApprovalGate, jobSummaryNode } from "./identity-check-nodes.js";

type IdentityCheckInput = typeof SeparationsIdentityCheckInput;
type IdentityCheckProof = StepProofSpec<IdentityCheckInput, typeof SeparationsIdentityCheckResultSchema>;

const NO_WRITE_PLAN_REASON =
  "this chunk resolves an identity and files nothing; the composed `separations` graph is where a write plan exists to show";

const IDENTITY_CHECK_VERDICTS: IdentityCheckProof["verdicts"] = [
  { key: "no-active-job", label: "No active job in UCPath", tone: "warning", tag: true },
  { key: "concurrent-jobs", label: "Concurrent active jobs", tone: "warning", tag: true },
  { key: "name-differs", label: "Name differs from UCPath", tone: "warning", tag: true },
];

const IDENTITY_CHECK_DETAILS: IdentityCheckProof["details"] = [
  { key: "ucpath-name", label: "UCPath shows", source: { nodeId: "job-summary", fieldPath: "displayedName" }, display: "text" },
  { key: "employment", label: "Employment", source: { nodeId: "comparison", fieldPath: "packet.jobs.disposition" }, display: "text" },
  { key: "name-tier", label: "Name match", source: { nodeId: "comparison", fieldPath: "packet.nameTier" }, display: "text" },
  { key: "approval-shape", label: "Approval required", source: { nodeId: "comparison", fieldPath: "packet.approvalShape" }, display: "text" },
];

const IDENTITY_CHECK_NODE_PURPOSES: IdentityCheckProof["nodePurposes"] = [
  {
    nodeId: "job-summary",
    purpose:
      "Reads the subject's whole UCPath job summary grid verbatim — every row, every status — and " +
      "classifies nothing; the disposition is a separate, pure fold.",
  },
  {
    nodeId: "name-search",
    purpose: "Searches UCPath Person Organizational Summary by the Employee ID bound to this identity check.",
  },
  {
    nodeId: "comparison",
    purpose:
      "Builds the identity evidence packet — DISCONFIRMING evidence first — and the digest that " +
      "machine verification or an operator decision binds to. Pure: it reaches no browser.",
  },
  {
    nodeId: "identity-approval",
    purpose:
      "Requires the typed operator resolve-gate command when the packet's EID came from a name search; " +
      "a supplied-EID packet makes this declared condition false and records no human decision.",
  },
  {
    nodeId: "approval",
    purpose:
      "Re-derives the evidence and produces explicit machine-verification or operator-approval " +
      "authority. It re-runs on every attempt, so moved evidence or identity origin cannot reuse an old answer.",
  },
];

const IDENTITY_CHECK_SCENARIOS: IdentityCheckProof["scenarios"] = [
  "separations-identity-check/single-active-job",
  "separations-identity-check/similar-name-never-auto-proceeds",
  "separations-identity-check/different-name-two-candidates",
  "separations-identity-check/already-terminated-single-row",
  "separations-identity-check/already-terminated-multi-row",
  "separations-identity-check/concurrent-active-jobs",
  "separations-identity-check/unreadable-department",
  "separations-identity-check/job-summary-not-found",
  "separations-identity-check/gate-approved",
  "separations-identity-check/gate-rejected",
  "separations-identity-check/gate-evidence-moved",
];

function identityCheckProofSteps(author: WorkflowAuthor<IdentityCheckInput>): ReturnType<IdentityCheckProof["steps"]> {
  const { task, gate, result } = author;
  const jobSummary = task(jobSummaryNode, [], ({ input }) => ({ emplId: input.emplId }));
  const eidSearch = task(employeeIdSearchNode, [], ({ input }) => ({ kind: "by-eid" as const, emplId: input.emplId }));
  const comparison = task(comparisonNode, [jobSummary, eidSearch], ({ input, outputs }) => ({
    documentNumber: input.documentNumber,
    documentName: input.employeeName,
    documentEid: input.documentEid,
    emplId: input.emplId,
    emplIdSource: input.emplIdSource,
    jobSummary: outputs[JOB_SUMMARY_NODE],
    nameSelection: outputs[NAME_SEARCH_NODE].selection,
    searchedEmployeeId: input.emplId,
    plan: noSeparationWritePlan(NO_WRITE_PLAN_REASON),
  }));
  const identityGate = gate(identityApprovalGate, [comparison]);
  const approval = task(approvalNode, [comparison, identityGate], ({ outputs }) => ({
    packet: outputs[COMPARISON_NODE].packet,
    evidenceDigest: outputs[COMPARISON_NODE].evidenceDigest,
    approval: outputs[GATE_NODE],
  }));
  return {
    steps: [
      [IDENTITY_CHECK_STEP, [eidSearch, jobSummary]],
      [IDENTITY_REVIEW_STEP, [comparison, identityGate, approval]],
    ],
    result: result(SeparationsIdentityCheckResultSchema, [approval], ({ outputs }) => outputs[APPROVAL_NODE]),
  };
}

export function buildIdentityCheckProof(): IdentityCheckProof {
  return {
    version: 1,
    code: "si",
    label: "Identity Check",
    summary: "Chunk 3 of the separations migration: the UCPath identity passage, read-only, carrying ref write-safety " +
      "§14's typed authority. A supplied EID verified by UCPath read-back proceeds with machine authority; " +
      "a name-resolved EID parks for the operator gate.",
    icon: "ShieldCheck",
    category: "separation",
    canonicalInput: SeparationsIdentityCheckCanonicalInput,
    inputSubject: "eid",
    surface: { shape: "single" },
    enqueue: "reject-active",
    actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {},
    verdicts: IDENTITY_CHECK_VERDICTS,
    details: IDENTITY_CHECK_DETAILS,
    subjectProjection: { nodeId: "job-summary", fieldPath: "displayedName" },
    identity: { matchKey: (input) => `separations-identity:${input.documentNumber}:${input.emplId}` },
    presentation: {
      title: (input) => `${input.employeeName} (${input.emplId})`,
      subtitle: (input) => `Separation document ${input.documentNumber}`,
    },
    nodePurposes: IDENTITY_CHECK_NODE_PURPOSES,
    scenarios: IDENTITY_CHECK_SCENARIOS,
    input: SeparationsIdentityCheckInput,
    steps: identityCheckProofSteps,
  };
}
