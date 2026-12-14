import { z } from "zod";
import { KualiDocumentNumberSchema } from "../../../../models/ui/kuali-document-identity.js";
import { KualiEidFieldSchema } from "../../../../models/ui/kuali-separation-document.js";
import { defineCanonicalInput } from "../../../../models/workflow/canonical-input.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import {
  IdentityEidSourceSchema,
  JobSummaryClassificationSchema,
  ResolvedIdentitySubjectSchema,
} from "../../../../rules/separations/index.js";

const IdentityCheckInputShape = {
  documentNumber: KualiDocumentNumberSchema,
  employeeName: z.string().min(1),
  emplId: EidSchema,
  emplIdSource: IdentityEidSourceSchema,
  documentEid: KualiEidFieldSchema,
} as const;
function refineIdentityInput(
  input: Readonly<{
    emplId: string;
    emplIdSource: z.infer<typeof IdentityEidSourceSchema>;
    documentEid: z.infer<typeof KualiEidFieldSchema>;
  }>,
  context: z.RefinementCtx,
): void {
  const documentValue =
    input.documentEid.state === "present" ? input.documentEid.value : undefined;
  if (input.emplIdSource === "document-eid" && documentValue !== input.emplId) {
    context.addIssue({
      code: "custom",
      path: ["emplIdSource"],
      message:
        "a document-eid source requires the document's own EID field to hold exactly this EID",
    });
  }
  if (input.emplIdSource !== "document-eid" && input.emplIdSource !== "operator-entered" && documentValue !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["emplIdSource"],
      message: `${input.emplIdSource} requires the document to supply no EID`,
    });
  }
}
export const SeparationsIdentityCheckInput = z
  .strictObject(IdentityCheckInputShape)
  .superRefine(refineIdentityInput);
export const SeparationsIdentityCheckCanonicalInput = defineCanonicalInput(
  SeparationsIdentityCheckInput,
  z.strictObject(IdentityCheckInputShape).superRefine(refineIdentityInput),
  [
    {
      documentNumber: "4510",
      employeeName: "Sampleworker, Casefixture",
      emplId: "10873698",
      emplIdSource: "document-eid",
      documentEid: { state: "present", value: "10873698" },
    },
    {
      documentNumber: "4511",
      employeeName: "Canonical Harness Person",
      emplId: "10873698",
      emplIdSource: "canonical-eid",
      documentEid: {
        state: "absent",
        reason: "the harness supplies the EID directly",
      },
    },
    {
      documentNumber: "4502",
      employeeName: "Exampleperson, Identity Middle",
      emplId: "10401814",
      emplIdSource: "name-resolved",
      documentEid: {
        state: "absent",
        reason: "the separation document's EID field was blank",
      },
    },
  ],
);
export const SeparationsIdentityCheckResultSchema = z.strictObject({
  documentNumber: z.string().min(1),
  approved: ResolvedIdentitySubjectSchema,
  jobs: JobSummaryClassificationSchema,
});
