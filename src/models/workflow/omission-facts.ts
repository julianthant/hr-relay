import { z } from "zod";
import type { JsonObject, JsonValue } from "../../rules/validation/canonical-json.js";
import { DateOnlySchema, EID_PATTERN } from "../../rules/identity/ids.js";
import { I9SignerOutputSchema, manualI9Signer } from "../systems/i9/read-section2-signer.js";
import { crmManualRecordsIssue } from "../workflows/crm-doc-download/manual-records.js";
import { parseManualOcrDocumentValues, parseManualOcrPageValues } from "../workflows/ocr-page/input.js";
import { ValueFieldPathSchema } from "./rerun-values.js";
import type { StepOmissionField, StepOmissionInput } from "./step-omission.js";

const FieldKeySchema = z.string().regex(/^[a-z][a-zA-Z0-9]*$/u, "an omission field key is a camelCase identifier");

const FieldBase = {
  key: FieldKeySchema,
  label: z.string().min(1),
  help: z.string().min(1).optional(),
  optional: z.literal(true).optional(),
  requiredWhen: z.strictObject({ field: FieldKeySchema, equals: z.string().min(1) }).optional(),
  withheld: z.literal(true).optional(),
  replaces: z.strictObject({ nodeId: z.string().min(1), path: ValueFieldPathSchema }).optional(),
};

export const StepOmissionFieldSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...FieldBase, kind: z.literal("text"), format: z.enum(["crm-document-records", "ocr-page-reading"]).optional() }),
  z.strictObject({ ...FieldBase, kind: z.literal("us-date") }),
  z.strictObject({ ...FieldBase, kind: z.literal("iso-date") }),
  z.strictObject({ ...FieldBase, kind: z.literal("eid") }),
  z.strictObject({ ...FieldBase, kind: z.literal("integer"), min: z.number().int().optional() }),
  z.strictObject({ ...FieldBase, kind: z.literal("boolean") }),
  z.strictObject({ ...FieldBase, kind: z.literal("enum"), values: z.array(z.string().min(1)).min(1) }),
  z.strictObject({ ...FieldBase, kind: z.literal("text-list"), format: z.literal("ocr-document-readings").optional() }),
]);

export const StepOmissionFormSchema = z.strictObject({
  format: z.literal("i9-signer-result").optional(),
  allOrNone: z.literal(true).optional(),
  fields: z.array(StepOmissionFieldSchema).superRefine((fields, ctx) => {
    const seen = new Set<string>();
    for (const field of fields) {
      if (seen.has(field.key)) ctx.addIssue({ code: "custom", message: `omission field "${field.key}" is declared twice` });
      seen.add(field.key);
      const condition = field.requiredWhen;
      if (condition === undefined) continue;
      const choice = fields.find(candidate => candidate.key === condition.field);
      if (field.optional !== true || choice?.kind !== "enum" || choice.key === field.key || !choice.values.includes(condition.equals)) {
        ctx.addIssue({ code: "custom", message: `omission field "${field.key}" needs an optional field and an existing choice in another field` });
      }
    }
  }),
}).refine(form => form.allOrNone !== true || form.fields.length >= 2 && form.fields.every(field => field.optional === true),
  { path: ["allOrNone"], message: "An all-or-none form needs at least two fields, all optional." });
export type StepOmissionForm = z.infer<typeof StepOmissionFormSchema>;

export const US_DATE_PATTERN = /^(0[1-9]|1[0-2])\/(0[1-9]|[12]\d|3[01])\/\d{4}$/u;

export function parseUsDateFact(text: string): string | undefined {
  if (!US_DATE_PATTERN.test(text)) return undefined;
  const [month, day, year] = text.split("/");
  return DateOnlySchema.safeParse(`${year}-${month}-${day}`).data;
}

const FIRST_TYPED_DATE = "1000-01-01";
const TYPED_YEAR_MESSAGE = "a typed date must carry a four-digit year from 1000";

export function parseTypedDate(text: string): string | undefined {
  const date = parseUsDateFact(text);
  return date !== undefined && date >= FIRST_TYPED_DATE ? date : undefined;
}

export const usDateCalendarCheck = z.refine<string>((text) => parseUsDateFact(text) !== undefined,
  "a date fact must be a valid calendar date in MM/DD/YYYY");
export const scalarFacts = Object.freeze({
  "us-date": z.string().check(usDateCalendarCheck),
  "iso-date": z.iso.date(),
  eid: z.string().regex(EID_PATTERN, "an employee id fact must be eight digits beginning with 10"),
});

const typedFacts = Object.freeze({
  ...scalarFacts,
  "us-date": scalarFacts["us-date"].refine(text => parseTypedDate(text) !== undefined, TYPED_YEAR_MESSAGE),
  "iso-date": scalarFacts["iso-date"].refine(date => date >= FIRST_TYPED_DATE, TYPED_YEAR_MESSAGE),
});
const FactOriginSchema = z.enum(["typed", "stored"]);
export type FactOrigin = z.infer<typeof FactOriginSchema>;

function fieldSchema(field: StepOmissionField, origin: FactOrigin, input?: StepOmissionInput): z.ZodType<JsonValue> {
  switch (field.kind) {
    case "text": {
      const text = z.string().trim().min(1);
      if (field.format === "ocr-page-reading") return text.superRefine((value, context) => {
        try { parseManualOcrPageValues(value); }
        catch { context.addIssue({ code: "custom", message: "Enter a valid JSON reading for the original page." }); }
      });
      return field.format === undefined ? text : text.superRefine((value, context) => {
        const message = crmManualRecordsIssue(value, input);
        if (message !== undefined) context.addIssue({ code: "custom", message });
      });
    }
    case "us-date":
    case "iso-date":
    case "eid": return (origin === "typed" ? typedFacts : scalarFacts)[field.kind];
    case "integer": return field.min === undefined ? z.number().int() : z.number().int().min(field.min);
    case "boolean": return z.boolean();
    case "enum": return z.string().refine((value) => field.values.includes(value), { message: `expected one of: ${field.values.join(", ")}` });
    case "text-list": {
      const lines = z.array(z.string().trim().min(1));
      return field.format === undefined ? lines : lines.superRefine((value, context) => {
        try { parseManualOcrDocumentValues(value); }
        catch { context.addIssue({ code: "custom", message: "Enter one valid JSON reading per original page, in order." }); }
      });
    }
  }
}

export function stepOmissionFieldFactSchema(field: StepOmissionField, origin: FactOrigin, input?: StepOmissionInput): z.ZodType<JsonValue> {
  const schema = fieldSchema(field, origin, input);
  return field.optional === true ? schema.nullable() : schema;
}

export function refineFacts({ fields, format, allOrNone }: StepOmissionForm) {
  return (facts: JsonObject, ctx: z.RefinementCtx) => {
    const requireAll = allOrNone === true && fields.some(field => facts[field.key] !== null);
    for (const field of fields) {
      if (facts[field.key] !== null) continue;
      const condition = field.requiredWhen;
      if (requireAll) {
        ctx.addIssue({ code: "custom", path: [field.key], message: "Enter all fields or leave them all blank." });
      } else if (condition !== undefined && facts[condition.field] === condition.equals) {
        ctx.addIssue({ code: "custom", path: [field.key], message: "Enter a value for the selected choice." });
      }
    }
    if (format !== "i9-signer-result") return;
    const parsed = I9SignerOutputSchema.safeParse(manualI9Signer(facts));
    if (parsed.success) return;
    for (const issue of parsed.error.issues) {
      const keys = issue.code === "unrecognized_keys" ? issue.keys : [issue.path[0] ?? "i9Status"];
      for (const key of keys) ctx.addIssue({ code: "custom", path: [key], message: "Enter the values required for the selected I-9 status." });
    }
  };
}
