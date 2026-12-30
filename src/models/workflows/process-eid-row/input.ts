import { z } from "zod";
import { FingerprintSchema } from "../../../rules/identity/ids.js";
import { defineCanonicalInput } from "../../workflow/canonical-input.js";

export const ProcessEidSourceRow = z.strictObject({
  sourceDigest: FingerprintSchema, workbookId: z.string().min(1), workbookVersion: z.number().int().positive(),
  sheetId: z.string().min(1), rowId: z.string().min(1), sheet: z.string().min(1), sourceOrder: z.number().int().positive(),
});
export const ProcessEidRowInput = ProcessEidSourceRow.extend({
  livedName: z.string().refine(value => value === value.trim()), legalName: z.string().min(1).refine(value => value === value.trim()).optional(),
  transactionNumber: z.string().regex(/^T\d{4,}$/u), conflictRows: z.array(z.number().int().positive()),
}).refine(row => row.livedName !== "" || row.legalName !== undefined, "Process EID roster transaction has no lived or legal name");
export const PROCESS_EID_ROW_EXAMPLE = {
  sourceDigest: "a".repeat(64), workbookId: "fixture-library", workbookVersion: 1,
  sheetId: "fixture-sheet", rowId: "fixture-row", sheet: "Onboarding", sourceOrder: 2,
  livedName: "Jordan Sampleworker", transactionNumber: "T009000001", conflictRows: [],
};
export const ProcessEidRowCanonicalInput = defineCanonicalInput(ProcessEidRowInput, ProcessEidRowInput, [PROCESS_EID_ROW_EXAMPLE]);
