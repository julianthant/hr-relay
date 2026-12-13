import { z } from "zod";
import { KualiActionIdSchema, KualiDocumentNumberSchema, KualiTimekeeperNameSchema } from "../../../../models/ui/kuali-document-identity.js";
import { KualiEidFieldSchema, KualiFormDateSchema, KualiTransactionNumberSchema } from "../../../../models/ui/kuali-separation-document.js";
import {
  KualiFinalizationCommentsSchema,
  KualiPayrollTitleCodeSchema,
  KualiPayrollTitleSchema,
  KualiSavedFinalizationProofSchema,
} from "../../../../models/ui/kuali-separation-finalization.js";
import { UcpathJobCellSchema } from "../../../../models/ui/ucpath-job-summary.js";
import { UcpathApprovalStatusSchema } from "../../../../models/ui/ucpath-ss-smart-hr.js";
import { defineCanonicalInput } from "../../../../models/workflow/canonical-input.js";
import { VerifiedWriteDispositionSchema } from "../../../../models/write-safety/write-resolution.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import { IdentityEidSourceSchema, ResolvedIdentitySubjectSchema } from "../../../../rules/separations/index.js";

const FinalizationInputShape = {
  actionId: KualiActionIdSchema,
  documentNumber: KualiDocumentNumberSchema,
  employeeName: z.string().min(1),
  emplId: EidSchema,
  emplIdSource: IdentityEidSourceSchema,
  documentEid: KualiEidFieldSchema,
  ucpathDeptId: UcpathJobCellSchema,
  ucpathDepartment: UcpathJobCellSchema,
  observedDepartmentOptions: z.array(z.string().min(1)).min(1),
  payrollTitleCode: KualiPayrollTitleCodeSchema,
  payrollTitle: KualiPayrollTitleSchema,
  timekeeperName: KualiTimekeeperNameSchema,
  lastDayWorked: KualiFormDateSchema,
  separationDate: KualiFormDateSchema,
  terminationEffectiveDate: KualiFormDateSchema,
  transactionNumber: KualiTransactionNumberSchema,
  transactionApprovalStatus: UcpathApprovalStatusSchema,
  timekeeperComments: KualiFinalizationCommentsSchema,
  observedExistingComments: z.string().max(4000),
} as const;
export const SeparationsKualiFinalizationInput = z.strictObject(
  FinalizationInputShape,
);
export const SeparationsKualiFinalizationCanonicalInput = defineCanonicalInput(
  SeparationsKualiFinalizationInput,
  z.strictObject(FinalizationInputShape),
  [
    {
      actionId: "6a7a33b2ac106d428b3217e0",
      documentNumber: "4510",
      employeeName: "Sampleworker, Casefixture",
      emplId: "10873698",
      emplIdSource: "document-eid",
      documentEid: { state: "present", value: "10873698" },
      ucpathDeptId: { state: "present", value: "000412" },
      ucpathDepartment: {
        state: "present",
        value: "HOUSING/DINING/HOSPITALITY",
      },
      observedDepartmentOptions: [
        "- - -",
        "000412 - Housing/Dining/Hospitality",
      ],
      payrollTitleCode: "004921",
      payrollTitle: "STDT 2",
      timekeeperName: "Deterministic Timekeeper",
      lastDayWorked: "06/09/2026",
      separationDate: "06/10/2026",
      terminationEffectiveDate: "06/11/2026",
      transactionNumber: "T002209631",
      transactionApprovalStatus: "Pending",
      timekeeperComments:
        "Termination effective date set from the reconciled separation date.",
      observedExistingComments: "",
    },
  ],
);
export const SeparationsKualiFinalizationResultSchema = z.strictObject({
  documentNumber: z.string().min(1),
  approved: ResolvedIdentitySubjectSchema,
  department: z.strictObject({
    option: z.string().min(1),
    departmentCode: z.string().min(1),
  }),
  finalization: z.strictObject({
    disposition: VerifiedWriteDispositionSchema,
    proof: KualiSavedFinalizationProofSchema,
  }),
});
