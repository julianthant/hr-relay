import { z } from "zod";
import { UcpathReadJobSummary } from "../../../../models/systems/ucpath/read-job-summary.js";
import { SearchPersonOrg } from "../../../../models/systems/ucpath/search-person-org.js";
import {
  UcpathPendingSweepSettlementProofSchema,
  UcpathTerminationProofSchema,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../models/workflow/presentation.js";
import { SeparationsMatchIdentity } from "../../../../models/workflows/separations/match-identity.js";
import {
  SeparationsMatchTerminationType,
} from "../../../../models/workflows/separations/match-termination-type.js";
import { SeparationsVerifyIdentityApproval } from "../../../../models/workflows/separations/verify-identity-approval.js";
import { VerifiedWriteDispositionSchema } from "../../../../models/write-safety/write-resolution.js";
import {
  IdentityApprovalResultSchema,
  ResolvedIdentitySubjectSchema,
  noSeparationWritePlan,
} from "../../../../rules/separations/index.js";
import type { StepProofSpec, WorkflowAuthor, WorkflowEntryScope } from "../../../../workflow-kit/workflow-definition.js";
import type {
  PENDING_TERMINATION_STEP,
  SeparationsUcpathTerminationInput,
  UCPATH_TRANSACTION_STEP,
  clearPendingNode,
  fileTerminationNode,
  pendingSetNode,
} from "./step.js";
import { PROOF_DETAILS, PROOF_NODE_PURPOSES, PROOF_SCENARIOS, PROOF_VERDICTS } from "./proof-catalog.js";

const SeparationsUcpathTerminationResultSchema = z.strictObject({
  documentNumber: z.string().min(1),
  approved: ResolvedIdentitySubjectSchema,
  pendingSweep: z.strictObject({
    disposition: VerifiedWriteDispositionSchema,
    proof: UcpathPendingSweepSettlementProofSchema,
  }),
  termination: z.strictObject({
    disposition: VerifiedWriteDispositionSchema,
    proof: UcpathTerminationProofSchema,
  }),
});

type ProofInput = typeof SeparationsUcpathTerminationInput;
type ProofAuthor = WorkflowAuthor<ProofInput>;
type Reads = ReturnType<typeof authorReads>;
type TerminationProofNodes = Readonly<{
  pendingStep: typeof PENDING_TERMINATION_STEP;
  transactionStep: typeof UCPATH_TRANSACTION_STEP;
  pendingSet: typeof pendingSetNode;
  clearPending: typeof clearPendingNode;
  fileTermination: typeof fileTerminationNode;
}>;
type Approval = ReturnType<typeof authorApproval>;

function authorReads({ task }: ProofAuthor) {
  const jobSummary = task({
    id: "job-summary",
    contract: UcpathReadJobSummary,
    label: "Job Summary",
    replay: "checkpoint",
  }, [], ({ input }) => ({ emplId: input.emplId }));
  const nameSearch = task({
    id: "name-search",
    contract: SearchPersonOrg,
    label: "Name Search",
    replay: "checkpoint",
  }, [], ({ input }) => ({
    kind: "by-name" as const,
    name: input.employeeName,
    keepNonHdh: true,
  }));
  const terminationType = task({
    id: "termination-type",
    contract: SeparationsMatchTerminationType,
    label: "Termination Type",
    replay: "checkpoint",
  }, [], ({ input }) => ({
    terminationType: input.terminationType,
    observedOptions: input.observedTerminationTypeOptions,
    documentNumber: input.documentNumber,
  }));
  return { jobSummary, nameSearch, terminationType };
}

function authorApproval({ task, gate }: ProofAuthor, { jobSummary, nameSearch, terminationType }: Reads) {
  const comparison = task({
    id: "comparison",
    contract: SeparationsMatchIdentity,
    label: "Identity Comparison",
    replay: "checkpoint",
  }, [jobSummary, nameSearch], ({ input, outputs }) => ({
    documentNumber: input.documentNumber,
    documentName: input.employeeName,
    documentEid: input.documentEid,
    emplId: input.emplId,
    emplIdSource: input.emplIdSource,
    jobSummary: outputs["job-summary"],
    nameSelection: outputs["name-search"].selection,
    plan: noSeparationWritePlan(
      "this chunk files the UCPath termination alone; the composed `separations` graph is where the whole write plan — the Kuali finalization included — exists to show",
    ),
  }));
  const identityGate = gate({
    id: "identity-approval",
    label: "Identity Approval",
    statusKey: "awaitingIdentityApproval",
    result: IdentityApprovalResultSchema,
    when: {
      kind: "is-true",
      of: { from: "node", nodeId: "comparison", path: "approvalRequired" },
    },
  }, [comparison, terminationType]);
  const approval = task({
    id: "approval",
    contract: SeparationsVerifyIdentityApproval,
    label: "Approval Check",
    replay: "always-rerun",
  }, [comparison, identityGate], ({ outputs }) => ({
    packet: outputs["comparison"].packet,
    evidenceDigest: outputs["comparison"].evidenceDigest,
    approval: outputs["identity-approval"],
  }));
  return { comparison, identityGate, approval };
}

function selectedPosition(summary: z.output<typeof UcpathReadJobSummary.output>, record: string) {
  const rows = summary.jobRows.filter(row => row.emplRecord === record);
  const position = rows[0]?.positionNumber;
  if (rows.length !== 1 || position?.state !== "present") throw new Error("UCPath did not prove one position for the selected employment record");
  return position.value;
}

function authorFiling({ task, transaction }: ProofAuthor, { approval }: Approval, { terminationType, jobSummary }: Reads, nodes: TerminationProofNodes) {
  const pendingSet = task(nodes.pendingSet, [approval], ({ outputs }) => ({
    emplId: outputs["approval"].approved.emplId,
    expectedName: outputs["approval"].approved.ucpathName,
  }));
  const sweepDependencies = [approval, pendingSet, jobSummary] as const;
  const sweepTarget = ({ input, outputs }: WorkflowEntryScope<ProofInput, typeof sweepDependencies>) => ({
    emplId: outputs["approval"].approved.emplId,
    expectedName: outputs["approval"].approved.ucpathName,
    observedSet: outputs["pending-set"],
    filing: {
      emplRecord: input.emplRecord,
      positionNumber: selectedPosition(outputs["job-summary"], input.emplRecord),
      effectiveDate: input.effectiveDate,
      initiatorComments: input.initiatorComments,
    },
  });
  const clearPending = transaction(nodes.clearPending, sweepDependencies, { prepareBind: sweepTarget, commitBind: sweepTarget });
  const filingDependencies = [approval, terminationType, clearPending, jobSummary] as const;
  const filingTarget = ({ input, outputs }: WorkflowEntryScope<ProofInput, typeof filingDependencies>) => ({
    emplId: outputs["approval"].approved.emplId,
    expectedName: outputs["approval"].approved.ucpathName,
    emplRecord: input.emplRecord,
    positionNumber: selectedPosition(outputs["job-summary"], input.emplRecord),
    effectiveDate: input.effectiveDate,
    template: outputs["termination-type"].template,
    reasonCode: outputs["termination-type"].reasonCode,
    lastDateWorked: input.lastDateWorked,
    initiatorComments: input.initiatorComments,
  });
  const fileTermination = transaction(nodes.fileTermination, filingDependencies, {
    prepareBind: filingTarget,
    commitBind: filingTarget,
  });
  return { pendingSet, clearPending, fileTermination };
}

function authorProofSteps(author: ProofAuthor, nodes: TerminationProofNodes) {
  const reads = authorReads(author);
  const identity = authorApproval(author, reads);
  const { pendingSet, clearPending, fileTermination } = authorFiling(author, identity, reads, nodes);
  const { jobSummary, nameSearch, terminationType } = reads, { comparison, identityGate, approval } = identity;
  return {
    steps: [
      [nodes.pendingStep, [jobSummary, nameSearch, terminationType, comparison, identityGate, approval, pendingSet, clearPending]],
      [nodes.transactionStep, [fileTermination]],
    ] as const,
    result: author.result(
      SeparationsUcpathTerminationResultSchema,
      [approval, clearPending, fileTermination],
      ({ outputs }) => ({
        documentNumber: outputs["approval"].documentNumber,
        approved: outputs["approval"].approved,
        pendingSweep: {
          disposition: outputs["clear-pending"].disposition,
          proof: outputs["clear-pending"].output.cleared,
        },
        termination: {
          disposition: outputs["file-termination"].disposition,
          proof: outputs["file-termination"].output.receipt,
        },
      }),
    ),
  };
}

export type TerminationProofSpec = StepProofSpec<ProofInput, typeof SeparationsUcpathTerminationResultSchema>;

export function terminationProofBase(
  nodes: TerminationProofNodes,
): Omit<TerminationProofSpec, "identity" | "presentation" | "input" | "canonicalInput"> {
  return {
    version: 1,
    code: "st",
    label: "UCPath Termination",
    summary: "Chunk 4 of the separations migration: the UCPath termination FILING, provable alone. Reads the "
      + "identity picture, parks for approval, clears any pending termination already on the record, then "
      + "files the termination through the Smart HR wizard.",
    icon: "ShieldCheck",
    category: "separation",
    inputSubject: "eid",
    surface: { shape: "single" },
    enqueue: "reject-active",
    actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {},
    verdicts: PROOF_VERDICTS,
    details: PROOF_DETAILS,
    nodePurposes: PROOF_NODE_PURPOSES,
    scenarios: PROOF_SCENARIOS,
    steps: (author) => authorProofSteps(author, nodes),
  };
}
