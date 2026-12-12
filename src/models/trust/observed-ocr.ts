import type { z } from "zod";
import type { JsonValue } from "../../rules/validation/canonical-json.js";
import { RedactedFieldSchema } from "../../rules/redaction/redaction.js";
import { AdmittedAnswerSchema } from "../ocr/extraction.js";
import { OCR_FORMS } from "../ocr/form-registry.js";
const OCR_SSN_ANSWER_PATHS: ReadonlySet<string> = new Set(Object.values(OCR_FORMS).flatMap(({ fields }) =>
  fields.filter(({ canonicalFieldId }) => canonicalFieldId === "ssn").map(({ path }) => path)));

const OCR_SSN_MASK = "[SSN masked]";

function maskOcrSsnAnswers(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(maskOcrSsnAnswers);
  if (value === null || typeof value !== "object") return value;
  const answer = AdmittedAnswerSchema.safeParse(value);
  if (answer.success && OCR_SSN_ANSWER_PATHS.has(answer.data.path)) {
    if (answer.data.state === "read") return { ...answer.data, raw: OCR_SSN_MASK, value: OCR_SSN_MASK };
    if (answer.data.state === "unreadable") return { ...answer.data, raw: OCR_SSN_MASK, reason: OCR_SSN_MASK };
    return answer.data;
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, maskOcrSsnAnswers(child)]));
}

export function maskObservedOcrSsn(field: z.infer<typeof RedactedFieldSchema>): z.infer<typeof RedactedFieldSchema> {
  if (field.state !== "allowed") return field;
  return RedactedFieldSchema.parse({ ...field, value: maskOcrSsnAnswers(field.value) });
}
