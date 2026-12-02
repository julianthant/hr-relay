import { z } from "zod";
import { MatchActiveEmploymentOutputSchema } from "../../../../models/workflows/separations/match-active-employment.js";
import { ReadSeparationPlanOutputSchema } from "../../../../models/workflows/separations/read-separation-plan.js";
import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { SeparationsMatchIdentity } from "../../../../models/workflows/separations/match-identity.js";
import {
  SeparationsMatchSeparationSubject,
} from "../../../../models/workflows/separations/match-separation-subject.js";
import {
  SeparationsVerifyIdentityApproval
} from "../../../../models/workflows/separations/verify-identity-approval.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import { IdentityApprovalResultSchema } from "../../../../rules/separations/identity-approval.js";
import { classifyNameSimilarity } from "../../../../rules/matching/name-match.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import type { WorkflowGroupOptions } from "../../../../workflow-kit/workflow-definition.js";
import { defineStepEntries } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";
import { EMPLOYMENT_NODE, SUBJECT_NODE } from "../identity-check/step.js";

export const IDENTITY_REVIEW_STEP = defineWorkflowStep({
  key: "identity-review",
  label: "Identity approval",
});

/** Operator text and fields for this group in Explorer and Logs. */
export const IDENTITY_REVIEW_DISPLAY = {
  description: "Compare the document with UCPath and wait for your approval when they do not agree.",
  system: "local",
  operatorFields: [
    { label: "UCPath name", example: "Quillan, Petra A.", sources: [{ nodeId: "comparison", kind: "output", fieldPath: "packet.ucpathName" }] },
    { label: "Document name", example: "Quillan, Petra A.", sources: [{ nodeId: "comparison", kind: "output", fieldPath: "packet.documentName" }] },
  ],
  review: {
    pages: [
      {
        id: "identity-review",
        title: "Identity comparison",
        mode: "Read only",
        nodeIds: ["comparison", "identity-approval", "approval"],
        lines: [
          { id: "compare-identities", kind: "check", text: "Compare document and UCPath identity evidence.", nodeIds: ["comparison"] },
          { id: "request-approval", kind: "action", text: "Request operator approval when the names or identifiers require it.", nodeIds: ["identity-approval"], when: [{ "identity-result": ["true"] }] },
          { id: "verify-approval", kind: "check", text: "Verify the approval against the comparison evidence.", nodeIds: ["approval"] }
        ],
        fields: [
          {
            id: "ucpath-name",
            operatorField: "UCPath name",
            source: {
              origin: "UCPath",
              detail: "Name in the selected UCPath record.",
              chain: [{ label: "UCPath result", detail: "Read the name of the UCPath person selected for comparison." }],
              read: { stepKey: "identity-review", page: "Identity comparison", field: "UCPath name" }
            }
          },
          {
            id: "document-name",
            operatorField: "Document name",
            source: {
              origin: "Kuali",
              detail: "Name read from the Kuali separation request.",
              chain: [],
              read: { stepKey: "kuali-extraction", page: "Kuali RRSS Separation Request Form", field: "Employee" }
            }
          }
        ]
      }
    ],
    branchLabels: [],
    decisions: [{
      id: "identity-result", label: "Identity result", reads: { nodeId: "comparison", fieldPath: "approvalRequired" },
      nodeIds: ["comparison", "identity-approval", "approval"], initial: "false",
      outcomes: [
        { value: "false", label: "Identity agrees", then: "Continues with the verified identity." },
        { value: "true", label: "Identity needs approval", then: "Waits for you to approve or correct the identity in Logs before anything is filed.", stops: true },
      ],
    }],
  } as const,
} satisfies WorkflowGroupOptions;

export const COMPARISON_NODE = "comparison";
export const GATE_NODE = "identity-approval";
export const APPROVAL_NODE = "approval";

const identityReviewEntries = defineStepEntries(IDENTITY_REVIEW_STEP);

export const comparisonNode = identityReviewEntries.task(COMPARISON_NODE, SeparationsMatchIdentity, {
  label: "Identity Comparison",
  replay: "checkpoint",
});

export const identityApprovalGate = identityReviewEntries.operatorGate(GATE_NODE, {
  label: "Identity Approval",
  statusKey: "awaitingIdentityApproval",
  result: IdentityApprovalResultSchema,
  when: { kind: "is-true", of: { from: "node", nodeId: COMPARISON_NODE, path: "approvalRequired" } },
});

export const approvalNode = identityReviewEntries.task(APPROVAL_NODE, SeparationsVerifyIdentityApproval, {
  label: "Approval Check",
  replay: "always-rerun",
});

const IdentityReviewFactsSchema = z.strictObject({ emplId: EidSchema, ucpathName: z.string().min(1) });

/** Off: no comparison and no approval prompt; typing the bound Employee ID is the operator's approval. */
export const IDENTITY_REVIEW_OMISSION: StepManualDeclaration = {
  form: {
    fields: [
      { key: "emplId", label: "Employee ID", kind: "eid" },
      { key: "ucpathName", label: "Name in UCPath", kind: "text", help: "Last, First, as UCPath shows it." },
    ],
  },
  produces: {
    [APPROVAL_NODE]: ({ facts, scope }) => {
      const typed = IdentityReviewFactsSchema.parse(facts);
      const plan = ReadSeparationPlanOutputSchema.parse(scope.outputs["plan"]);
      const employment = MatchActiveEmploymentOutputSchema.parse(scope.outputs[EMPLOYMENT_NODE]);
      const { emplId } = SeparationsMatchSeparationSubject.output.parse(scope.outputs[SUBJECT_NODE]);
      if (typed.emplId !== emplId) throw new Error("the typed Employee ID is not the run's Employee ID; nothing was written");
      const cell = (value: typeof employment.department) => value.state === "present" ? value.value : `(unreadable: ${value.reason})`;
      return {
        documentNumber: plan.documentNumber,
        approved: {
          authority: "operator-approval", emplId: typed.emplId, chosenFrom: "manual",
          evidenceDigest: sha256Hex(canonicalJsonStringify(typed)), ucpathName: typed.ucpathName,
          nameTier: classifyNameSimilarity(plan.employeeName, typed.ucpathName), approvalShape: "type-the-eid",
        },
        jobs: {
          disposition: "single-active-job", rowCount: 1, activeRowCount: 1, inactiveRowCount: 0, unknownRowCount: 0,
          rows: [{
            rowIndex: employment.rowIndex, emplRecord: employment.emplRecord, hrStatus: employment.hrStatus, tier: "active",
            department: cell(employment.department), jobTitle: employment.payrollTitle, effectiveDate: cell(employment.effectiveDate),
          }],
          unreadableCells: [],
        },
      };
    },
  },
  skips: [COMPARISON_NODE, GATE_NODE],
  skipsGatesAndTransactions: true,
};
