import { PERSON_LOOKUP_EXAMPLE_EID } from "../person-lookup/input.js";
import { z } from "zod";
import { DateOnlySchema, EidSchema } from "../../../rules/identity/ids.js";
import { defineCanonicalInput } from "../../workflow/canonical-input.js";
import { ApprovedOcrRecordInputSchema } from "../ocr/approved-record.js";
import { InputParserSpecSchema, TypedInputSurfaceSchema } from "../../workflow/ingress.js";

const direct = z.strictObject({ kind: z.literal("direct") });
const approved = {
  source: z.strictObject({ kind: z.literal("approved-ocr") }),
  approval: ApprovedOcrRecordInputSchema.shape.approval,
  record: ApprovedOcrRecordInputSchema.shape.record,
};
const fields = { emplId: EidSchema, expectedName: z.string().min(1).optional(), signatureDate: DateOnlySchema.optional() };
const canonical = z.union([z.strictObject({ ...fields, source: direct }), z.strictObject({ ...fields, ...approved })]);
export type OathSignatureInput = z.output<typeof canonical>;

export const OathSignatureInputSchema = z.union([
  z.strictObject({ ...fields, source: direct.default({ kind: "direct" }) }), z.strictObject({ ...fields, ...approved }),
]).superRefine(validateApprovedSigner);
export const OathSignatureCanonicalInput = defineCanonicalInput(OathSignatureInputSchema,
  canonical.superRefine(validateApprovedSigner), [{ emplId: PERSON_LOOKUP_EXAMPLE_EID }]);

function approvedSignerFields(record: z.output<typeof ApprovedOcrRecordInputSchema.shape.record>) {
  if (record.provenance === undefined ? !record.recordId.includes("#oath#") : record.provenance.pages.some(page => page.pageKind !== "oath")) {
    throw new Error("The approved signer must come from an oath record.");
  }
  const answer = (path: string) => record.fields.answers.find(value => value.path === path);
  const signed = record.fields.answers.filter(value => value.path === "employeeSigned");
  if (signed.length !== 1 || signed[0]?.state !== "read" || signed[0].value !== true) {
    throw new Error("The approved oath signer requires a confirmed employee signature.");
  }
  const name = answer("printedName");
  const date = answer("signatureDate");
  if (name?.state !== "read" || typeof name.value !== "string" || name.value.trim().length === 0) {
    throw new Error("The approved oath signer requires a printed name.");
  }
  if (date === undefined || date.state === "unreadable") throw new Error("The approved oath signature date is unresolved.");
  return { emplId: EidSchema.parse(record.assertedEid), expectedName: name.value,
    ...(date.state === "read" ? { signatureDate: DateOnlySchema.parse(date.value) } : {}) };
}

function validateApprovedSigner(input: OathSignatureInput, context: z.RefinementCtx) {
  if (input.source.kind === "direct") return;
  if (!("approval" in input)) throw new Error("An approved signer requires its OCR approval and record.");
  const admission = ApprovedOcrRecordInputSchema.safeParse({ approval: input.approval, record: input.record });
  if (!admission.success) {
    context.addIssue({ code: "custom", message: "The oath signer requires one ready approved OCR record." });
    return;
  }
  try {
    const expected = approvedSignerFields(input.record);
    if (input.emplId !== expected.emplId || input.expectedName !== expected.expectedName || input.signatureDate !== expected.signatureDate) {
      context.addIssue({ code: "custom", message: "The signer identity and date must equal the approved oath record." });
    }
  } catch (error) {
    context.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid approved oath signer." });
  }
}

export function buildApprovedOathSignerInput(
  approval: z.input<typeof ApprovedOcrRecordInputSchema.shape.approval>,
  record: z.input<typeof ApprovedOcrRecordInputSchema.shape.record>,
): OathSignatureInput {
  const admitted = ApprovedOcrRecordInputSchema.parse({ approval, record });
  return OathSignatureInputSchema.parse({ ...approvedSignerFields(admitted.record), source: { kind: "approved-ocr" }, ...admitted });
}

export const OATH_SIGNATURE_INPUT_PARSER = InputParserSpecSchema.parse({
  split: { kind: "delimited", delimiters: [",", ";", "\n"] },
  rules: [{ when: { kind: "pattern", pattern: "eid" }, emit: "emplId" }], unmatched: "Enter an Employee ID.",
});
export const OATH_SIGNATURE_TYPED_INPUT = TypedInputSurfaceSchema.parse({
  modeField: "mode", modeLabel: "Input", initialMode: "employee-ids", submitsMode: false,
  description: "Each Employee ID starts one signer. Leave Signature date blank to use the verified CRM witness date.",
  modes: [{ value: "employee-ids", label: "Employee IDs", inputLabel: "Employee IDs", placeholder: "Separate Employee IDs with semicolons",
    defaults: [], parser: { kind: "entries", spec: OATH_SIGNATURE_INPUT_PARSER }, display: { kind: "first-present", fields: ["emplId"] }, identityFields: ["emplId"] }],
  controls: [{ kind: "date", field: "signatureDate", label: "Signature date", placement: "input", modes: ["employee-ids"], requires: [],
    required: false, refusal: "Choose a valid signature date or leave it blank for CRM." }],
});
