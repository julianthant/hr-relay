import type { z } from "zod";
import { SearchPersonOrg } from "../../../../models/systems/ucpath/search-person-org.js";
import { UcpathReadJobSummary } from "../../../../models/systems/ucpath/read-job-summary.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../models/workflow/presentation.js";
import { SeparationsMatchDepartmentOption } from "../../../../models/workflows/separations/match-department-option.js";
import { SeparationsMatchIdentity } from "../../../../models/workflows/separations/match-identity.js";
import { SeparationsVerifyIdentityApproval } from "../../../../models/workflows/separations/verify-identity-approval.js";
import { IdentityApprovalResultSchema, assertTerminationReceipt, noSeparationWritePlan } from "../../../../rules/separations/index.js";
import type { StepProofSpec, WorkflowAuthor } from "../../../../workflow-kit/workflow-definition.js";
import {
  SeparationsKualiFinalizationCanonicalInput,
  SeparationsKualiFinalizationInput,
  SeparationsKualiFinalizationResultSchema,
} from "./kuali-finalization-input.js";
import {
  FILING_PRESENCE_NODE,
  FINALIZE_NODE,
  KUALI_FINALIZATION_STEP,
  filingPresenceNode,
  finalizeKualiNode,
} from "./kuali-finalization-nodes.js";

type FinalizationInput = typeof SeparationsKualiFinalizationInput;
type FinalizationProof = StepProofSpec<FinalizationInput, typeof SeparationsKualiFinalizationResultSchema>;

const NO_WRITE_PLAN_REASON =
  "this chunk finalizes the Kuali document alone; the composed `separations` graph is where the whole write plan — the UCPath termination included — exists to show";

const JOB_SUMMARY_TASK = { id: "job-summary", contract: UcpathReadJobSummary, label: "Job Summary", replay: "checkpoint" } as const;
const NAME_SEARCH_TASK = { id: "name-search", contract: SearchPersonOrg, label: "Name Search", replay: "checkpoint" } as const;
const DEPARTMENT_OPTION_TASK = {
  id: "department-option",
  contract: SeparationsMatchDepartmentOption,
  label: "Department Option",
  replay: "checkpoint",
} as const;
const COMPARISON_TASK = { id: "comparison", contract: SeparationsMatchIdentity, label: "Identity Comparison", replay: "checkpoint" } as const;
const APPROVAL_TASK = { id: "approval", contract: SeparationsVerifyIdentityApproval, label: "Approval Check", replay: "always-rerun" } as const;
const IDENTITY_GATE = {
  id: "identity-approval",
  label: "Identity Approval",
  statusKey: "awaitingIdentityApproval",
  result: IdentityApprovalResultSchema,
  when: { kind: "is-true", of: { from: "node", nodeId: "comparison", path: "approvalRequired" } },
} as const;

const FINALIZATION_VERDICTS: FinalizationProof["verdicts"] = [
  { key: "no-active-job", label: "No active job in UCPath", tone: "warning", tag: true },
  { key: "concurrent-jobs", label: "Concurrent active jobs", tone: "warning", tag: true },
  { key: "name-differs", label: "Name differs from UCPath", tone: "warning", tag: true },
];

const FINALIZATION_DETAILS: FinalizationProof["details"] = [
  { key: "ucpath-name", label: "UCPath shows", source: { nodeId: "job-summary", fieldPath: "displayedName" }, display: "text" },
  { key: "department", label: "Department", source: { nodeId: "department-option", fieldPath: "option" }, display: "text" },
  { key: "transaction-number", label: "Transaction", source: { nodeId: FINALIZE_NODE, fieldPath: "savedState.fields.transactionNumber" }, display: "text" },
];

const FINALIZATION_NODE_PURPOSES: FinalizationProof["nodePurposes"] = [
  {
    nodeId: "job-summary",
    purpose:
      "Reads the subject's whole UCPath job summary grid verbatim — every row, every status — and " +
      "classifies nothing; the disposition is a separate, pure fold.",
  },
  {
    nodeId: "name-search",
    purpose:
      "Searches UCPath Person Org by the document's employee name, unconditionally, so the operator " +
      "sees every person that name matches rather than only the ones a similarity threshold selected.",
  },
  {
    nodeId: "department-option",
    purpose:
      "Resolves the subject's UCPath department to the exact option this document's OWN control offers, " +
      "refusing one the control does not carry. Pure: it reaches no browser.",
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
  {
    nodeId: "filing-presence",
    purpose:
      "Freshly verifies the exact asserted UCPath transaction still exists for the approved subject, " +
      "effective date, termination action, and acceptable status before Kuali can prepare.",
  },
  {
    nodeId: "finalize-kuali",
    purpose:
      "Stages every finalization field in ONE pass from the reconciled variables, saves once, and " +
      "proves the save by reloading and comparing each written field against exactly what was staged.",
  },
];

const FINALIZATION_SCENARIOS: FinalizationProof["scenarios"] = [
  "separations-kuali-finalization/stage-refusals",
  "separations-kuali-finalization/save-verify-read-back",
  "separations-kuali-finalization/department-option-refusals",
  "separations-kuali-finalization/dry-run-preview",
  "separations-kuali-finalization/subject-mismatch",
  "separations-kuali-finalization/committed",
  "separations-kuali-finalization/already-present",
  "separations-kuali-finalization/gate-approved",
  "separations-kuali-finalization/save-not-landed-parks",
];

function finalizationProofIdentity({ task, gate }: WorkflowAuthor<FinalizationInput>) {
  const jobSummary = task(JOB_SUMMARY_TASK, [], ({ input }) => ({ emplId: input.emplId }));
  const nameSearch = task(NAME_SEARCH_TASK, [], ({ input }) => ({
    kind: "by-name" as const,
    name: input.employeeName,
    keepNonHdh: true,
  }));
  const departmentOption = task(DEPARTMENT_OPTION_TASK, [jobSummary], ({ input }) => ({
    deptId: input.ucpathDeptId,
    department: input.ucpathDepartment,
    observedOptions: input.observedDepartmentOptions,
    documentNumber: input.documentNumber,
  }));
  const comparison = task(COMPARISON_TASK, [jobSummary, nameSearch], ({ input, outputs }) => ({
    documentNumber: input.documentNumber,
    documentName: input.employeeName,
    documentEid: input.documentEid,
    emplId: input.emplId,
    emplIdSource: input.emplIdSource,
    jobSummary: outputs["job-summary"],
    nameSelection: outputs["name-search"].selection,
    plan: noSeparationWritePlan(NO_WRITE_PLAN_REASON),
  }));
  const identityGate = gate(IDENTITY_GATE, [comparison, departmentOption]);
  const approval = task(APPROVAL_TASK, [comparison, identityGate], ({ outputs }) => ({
    packet: outputs["comparison"].packet,
    evidenceDigest: outputs["comparison"].evidenceDigest,
    approval: outputs["identity-approval"],
  }));
  return { jobSummary, nameSearch, departmentOption, comparison, identityGate, approval };
}

function finalizationProofBinding<Emplid, Department, TransactionNumber>(
  input: z.output<FinalizationInput>,
  emplId: Emplid,
  department: Department,
  transactionNumber: TransactionNumber,
) {
  return {
    actionId: input.actionId,
    documentNumber: input.documentNumber,
    emplId,
    variables: {
      department,
      payrollTitleCode: input.payrollTitleCode,
      payrollTitle: input.payrollTitle,
      timekeeperName: input.timekeeperName,
      lastDayWorked: input.lastDayWorked,
      separationDate: input.separationDate,
      terminationEffectiveDate: input.terminationEffectiveDate,
      transactionNumber,
      timekeeperComments: input.timekeeperComments,
      observedExistingComments: input.observedExistingComments,
    },
  };
}

function finalizationProofSteps(author: WorkflowAuthor<FinalizationInput>): ReturnType<FinalizationProof["steps"]> {
  const { task, transaction, result } = author;
  const { jobSummary, nameSearch, departmentOption, comparison, identityGate, approval } = finalizationProofIdentity(author);
  const filingPresence = task(filingPresenceNode, [approval], ({ input, outputs }) =>
    assertTerminationReceipt({
      transactionNumber: input.transactionNumber,
      approvalStatus: input.transactionApprovalStatus,
      approvedEmplId: outputs["approval"].approved.emplId,
      approvedName: outputs["approval"].approved.ucpathName,
      effectiveDate: input.terminationEffectiveDate,
    }),
  );
  const finalizeKuali = transaction(finalizeKualiNode, [approval, departmentOption, filingPresence], {
    prepareBind: ({ input, outputs }) =>
      finalizationProofBinding(input, outputs["approval"].approved.emplId, outputs["department-option"].option, outputs[FILING_PRESENCE_NODE].transactionId),
    commitBind: ({ input, outputs }) =>
      finalizationProofBinding(input, outputs["approval"].approved.emplId, outputs["department-option"].option, outputs[FILING_PRESENCE_NODE].transactionId),
  });
  return {
    steps: [[KUALI_FINALIZATION_STEP, [jobSummary, nameSearch, departmentOption, comparison, identityGate, approval, filingPresence, finalizeKuali]]],
    result: result(SeparationsKualiFinalizationResultSchema, [approval, departmentOption, finalizeKuali], ({ outputs }) => ({
      documentNumber: outputs["approval"].documentNumber,
      approved: outputs["approval"].approved,
      department: {
        option: outputs["department-option"].option,
        departmentCode: outputs["department-option"].departmentCode,
      },
      finalization: {
        disposition: outputs[FINALIZE_NODE].disposition,
        proof: outputs[FINALIZE_NODE].output.savedState,
      },
    })),
  };
}

export function buildKualiFinalizationProof(): FinalizationProof {
  return {
    version: 1,
    code: "sf",
    label: "Kuali Finalization",
    summary: "Chunk 5 of the separations migration: the Kuali finalization SAVE, provable alone. Reads the " +
      "identity picture, resolves the department option, parks for approval, then stages every " +
      "finalization field in one pass and saves once.",
    icon: "ShieldCheck",
    category: "separation",
    canonicalInput: SeparationsKualiFinalizationCanonicalInput,
    inputSubject: "eid",
    surface: { shape: "single" },
    enqueue: "reject-active",
    actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {},
    verdicts: FINALIZATION_VERDICTS,
    details: FINALIZATION_DETAILS,
    identity: { matchKey: (input) => `separations-kuali-finalization:${input.documentNumber}:${input.transactionNumber}` },
    presentation: {
      title: (input) => `Kuali ${input.documentNumber} finalization`,
      subtitle: (input) => `${input.employeeName} — ${input.transactionNumber}`,
    },
    nodePurposes: FINALIZATION_NODE_PURPOSES,
    scenarios: FINALIZATION_SCENARIOS,
    input: SeparationsKualiFinalizationInput,
    steps: finalizationProofSteps,
  };
}
