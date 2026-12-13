import { z } from "zod";
import { UcpathReadJobSummary } from "../../../../models/systems/ucpath/read-job-summary.js";
import { SearchPersonOrg } from "../../../../models/systems/ucpath/search-person-org.js";
import {
  KualiDocumentNumberSchema
} from "../../../../models/ui/kuali-document-identity.js";
import {
  KualiEidFieldSchema,
  KualiOptionFieldSchema,
} from "../../../../models/ui/kuali-separation-document.js";
import {
  UcpathPendingSweepSettlementProofSchema,
  UcpathTerminationProofSchema,
  UcpathUsDateSchema,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import { defineCanonicalInput } from "../../../../models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../models/workflow/presentation.js";
import { SeparationsMatchIdentity } from "../../../../models/workflows/separations/match-identity.js";
import {
  SeparationsMatchTerminationType,
} from "../../../../models/workflows/separations/match-termination-type.js";
import { SeparationsVerifyIdentityApproval } from "../../../../models/workflows/separations/verify-identity-approval.js";
import { VerifiedWriteDispositionSchema } from "../../../../models/write-safety/write-resolution.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import {
  IdentityApprovalResultSchema,
  ResolvedIdentitySubjectSchema,
  IdentityEidSourceSchema,
  noSeparationWritePlan,
} from "../../../../rules/separations/index.js";
import type { StepProofSpec, WorkflowAuthor, WorkflowEntryScope } from "../../../../workflow-kit/workflow-definition.js";
import {
  PENDING_SET_NODE,
  PENDING_TERMINATION_STEP,
  SWEEP_NODE,
  TERMINATION_NODE,
  UCPATH_TRANSACTION_STEP,
  clearPendingNode,
  fileTerminationNode,
  pendingSetNode,
} from "./nodes.js";
import { PROOF_DETAILS, PROOF_NODE_PURPOSES, PROOF_SCENARIOS, PROOF_VERDICTS } from "./proof-catalog.js";

const TerminationInputShape = {
  documentNumber: KualiDocumentNumberSchema,
  employeeName: z.string().min(1),
  emplId: EidSchema,
  emplIdSource: IdentityEidSourceSchema,
  documentEid: KualiEidFieldSchema,
  terminationType: KualiOptionFieldSchema,
  observedTerminationTypeOptions: z.array(z.string().min(1)).min(1),
  emplRecord: z.string().min(1),
  effectiveDate: UcpathUsDateSchema,
  lastDateWorked: UcpathUsDateSchema,
  initiatorComments: z.string().min(1),
} as const;
export const SeparationsUcpathTerminationInput = z.strictObject(TerminationInputShape);
export const SeparationsUcpathTerminationCanonicalInput = defineCanonicalInput(
  SeparationsUcpathTerminationInput,
  z.strictObject(TerminationInputShape),
  [
    {
      documentNumber: "4510",
      employeeName: "Sampleworker, Casefixture",
      emplId: "10873698",
      emplIdSource: "document-eid",
      documentEid: { state: "present", value: "10873698" },
      terminationType: { state: "present", value: "Graduated/No longer a Student" },
      observedTerminationTypeOptions: ["- - -", "Graduated/No longer a Student"],
      emplRecord: "0",
      effectiveDate: "06/11/2026",
      lastDateWorked: "06/10/2026",
      initiatorComments: "Separation filed from Kuali RRSS document 4510.",
    },
  ],
);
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

function authorFiling({ task, transaction }: ProofAuthor, { approval }: Approval, { terminationType }: Reads) {
  const pendingSet = task(pendingSetNode, [approval], ({ outputs }) => ({
    emplId: outputs["approval"].approved.emplId,
    expectedName: outputs["approval"].approved.ucpathName,
  }));
  const clearPending = transaction(clearPendingNode, [approval, pendingSet], {
    prepareBind: ({ outputs }) => ({
      emplId: outputs["approval"].approved.emplId,
      expectedName: outputs["approval"].approved.ucpathName,
      observedSet: outputs[PENDING_SET_NODE],
    }),
    commitBind: ({ outputs }) => ({
      emplId: outputs["approval"].approved.emplId,
      expectedName: outputs["approval"].approved.ucpathName,
      observedSet: outputs[PENDING_SET_NODE],
    }),
  });
  const filingDependencies = [approval, terminationType, clearPending] as const;
  const filingTarget = ({ input, outputs }: WorkflowEntryScope<ProofInput, typeof filingDependencies>) => ({
    emplId: outputs["approval"].approved.emplId,
    expectedName: outputs["approval"].approved.ucpathName,
    emplRecord: input.emplRecord,
    effectiveDate: input.effectiveDate,
    template: outputs["termination-type"].template,
    reasonCode: outputs["termination-type"].reasonCode,
    lastDateWorked: input.lastDateWorked,
    initiatorComments: input.initiatorComments,
  });
  const fileTermination = transaction(fileTerminationNode, filingDependencies, {
    prepareBind: filingTarget,
    commitBind: filingTarget,
  });
  return { pendingSet, clearPending, fileTermination };
}

function authorProofSteps(author: ProofAuthor) {
  const reads = authorReads(author);
  const identity = authorApproval(author, reads);
  const { pendingSet, clearPending, fileTermination } = authorFiling(author, identity, reads);
  const { jobSummary, nameSearch, terminationType } = reads, { comparison, identityGate, approval } = identity;
  return {
    steps: [
      [PENDING_TERMINATION_STEP, [jobSummary, nameSearch, terminationType, comparison, identityGate, approval, pendingSet, clearPending]],
      [UCPATH_TRANSACTION_STEP, [fileTermination]],
    ] as const,
    result: author.result(
      SeparationsUcpathTerminationResultSchema,
      [approval, clearPending, fileTermination],
      ({ outputs }) => ({
        documentNumber: outputs["approval"].documentNumber,
        approved: outputs["approval"].approved,
        pendingSweep: {
          disposition: outputs[SWEEP_NODE].disposition,
          proof: outputs[SWEEP_NODE].output.cleared,
        },
        termination: {
          disposition: outputs[TERMINATION_NODE].disposition,
          proof: outputs[TERMINATION_NODE].output.receipt,
        },
      }),
    ),
  };
}

export function buildTerminationProof(): StepProofSpec<ProofInput, typeof SeparationsUcpathTerminationResultSchema> {
  return {
    version: 1,
    code: "st",
    label: "UCPath Termination",
    summary: "Chunk 4 of the separations migration: the UCPath termination FILING, provable alone. Reads the "
      + "identity picture, parks for approval, clears any pending termination already on the record, then "
      + "files the termination through the Smart HR wizard.",
    icon: "ShieldCheck",
    category: "separation",
    canonicalInput: SeparationsUcpathTerminationCanonicalInput,
    inputSubject: "eid",
    surface: { shape: "single" },
    enqueue: "reject-active",
    actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {},
    verdicts: PROOF_VERDICTS,
    details: PROOF_DETAILS,
    identity: {
      matchKey: (input) => `separations-ucpath-termination:${input.emplId}:${input.effectiveDate}`,
    },
    presentation: {
      title: (input) => `${input.employeeName} (${input.emplId})`,
      subtitle: (input) => `Termination effective ${input.effectiveDate}`,
    },
    nodePurposes: PROOF_NODE_PURPOSES,
    scenarios: PROOF_SCENARIOS,
    input: SeparationsUcpathTerminationInput,
    steps: authorProofSteps,
  };
}
