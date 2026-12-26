import { z } from "zod";
import { DateOnlySchema, EidSchema } from "../../../rules/identity/ids.js";
import { defineCanonicalInput } from "../../workflow/canonical-input.js";

export function masksTransferEvidence(workflowId: string) {
  return workflowId === "salary-cost-transfer" || workflowId === "salary-cost-transfer-transfer";
}

export const SalaryCostTransferRequest = z.strictObject({ emplId: EidSchema, effectiveDate: DateOnlySchema, positionNumber: z.string().regex(/^\d{8}$/u) });
const triple = z.strictObject({ emplId: z.string().regex(/^10\d{6}\s+\d{2}\/\d{2}\/\d{4}\s+\d{8}$/u, "Use Employee ID MM/DD/YYYY Position Number") })
  .transform(({ emplId: request }) => {
    const [emplId, date, positionNumber] = request.split(/\s+/u), [month, day, year] = date.split("/");
    return { emplId, effectiveDate: `${year}-${month}-${day}`, positionNumber };
  }).pipe(SalaryCostTransferRequest);
export const SalaryCostTransferInput = z.union([SalaryCostTransferRequest, triple]);
export const SCT_INPUT_EXAMPLE = { emplId: "10000001", effectiveDate: "2026-09-13", positionNumber: "00012345" };
export const SalaryCostTransferCanonicalInput = defineCanonicalInput(SalaryCostTransferInput, SalaryCostTransferRequest, [SCT_INPUT_EXAMPLE, { emplId: "10000001 09/13/2026 00012345" }]);
