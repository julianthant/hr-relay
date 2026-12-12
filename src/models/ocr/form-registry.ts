import { field, OATH, I9, checkForm } from "./form-spec.js";
import { z } from "zod";
import { CanonicalFieldIdSchema } from "../fields/registry.js";

export const OcrFormTypeSchema = z.enum(["oath", "emergency-contact", "i9"]);
export type OcrFormType = z.infer<typeof OcrFormTypeSchema>;

export const OcrPageKindSchema = z.enum([
  "oath",
  "emergency-contact",
  "i9-section1",
  "i9-section2",
  "boilerplate",
  "unrelated",
  "blank",
]);
export type OcrPageKind = z.infer<typeof OcrPageKindSchema>;

export const OcrFieldPathSchema = z.string().regex(
  /^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*$/,
  "an OCR field path must be dotted camelCase",
);
export type OcrFieldPath = z.infer<typeof OcrFieldPathSchema>;

export const OcrFieldSpecSchema = z.strictObject({
  path: OcrFieldPathSchema,
  prompt: z.string().min(1),
  canonicalFieldId: CanonicalFieldIdSchema.nullable(),
  localKind: z.enum(["boolean", "text"]).nullable(),
  mandatory: z.boolean(),
  onPageKinds: z.array(OcrPageKindSchema).min(1).nullable(),
});
export type OcrFieldSpec = z.infer<typeof OcrFieldSpecSchema>;

export const OcrFormSpecSchema = z.strictObject({
  formType: OcrFormTypeSchema,
  title: z.string().min(1),
  lookup: z.enum(["person-lookup", "i9-lookup"]),
  pageKinds: z.array(OcrPageKindSchema).min(1),
  description: z.string().min(1),
  extractionNotes: z.array(z.string().min(1)),
  fields: z.array(OcrFieldSpecSchema).min(1),
});
export type OcrFormSpec = z.infer<typeof OcrFormSpecSchema>;

const EMERGENCY_CONTACT: z.input<typeof OcrFormSpecSchema> = {
  formType: "emergency-contact",
  lookup: "person-lookup",
  pageKinds: ["emergency-contact"],
  title: "Emergency contact form",
  description:
    "A UCSD R&R Emergency Contact Information form — ONE person per page, in two halves: the "
    + "EMPLOYEE's own details, and the EMERGENCY CONTACT they named. Keep the halves separate: a "
    + "phone number in the contact half is the contact's, never the employee's.",
  extractionNotes: [
    "Employee ID digits are read one at a time. Eight digits beginning `10`. Do NOT transpose "
      + "adjacent digits — 8↔9 and 3↔8 are the observed misreads (`10493848` reported when the paper "
      + "said `10493849`; `10493038` for `10493088`). Ignore stray marks and crossed-out characters; "
      + "read the final intended digits.",
    "Transcribe names letter by letter — do not drop or swap letters (`Morath`, not `Moath`; "
      + "`Cecillia`, not `Cecilia`). If only a first name is written for the contact, report exactly "
      + "that; never invent a surname.",
    "NEVER skip the contact's address because it resembles the employee's — report what is written in "
      + "the Emergency Contact address field. A blank contact address is `blank`; it does NOT mean "
      + "`same as the employee`, which is computed later from what you report.",
    "Include unit and mailstop prefixes in the street line (`0918, 3939 Miramar Street`, `Apt 5328`, "
      + "`H309`). A contact address may be foreign; report the parts that separate and leave the rest "
      + "`not-on-form` rather than forcing them into US fields.",
  ],
  fields: [
    field("employee.employeeId", "The employee's UCPath ID — eight digits beginning 10.", "eid"),
    field("employee.name", "The employee's printed name.", "fullName", { mandatory: true }),
    field("employee.dateCompleted", "The date the employee completed this form, exactly as written.", null),
    field("employee.address1", "The employee's street address line.", "address1"),
    field("employee.city", "The employee's city.", "city"),
    field("employee.state", "The employee's state.", "state"),
    field("employee.postalCode", "The employee's ZIP code.", "postalCode"),
    field("employee.cellPhone", "The employee's mobile telephone number.", "cellPhone"),
    field("employee.homePhone", "The employee's home telephone number.", "homePhone"),
    field("contact.name", "The EMERGENCY CONTACT's printed name.", "fullName", { mandatory: true }),
    field("contact.relationship", "How the emergency contact is related to the employee.", "relationship", { mandatory: true }),
    field("contact.cellPhone", "The emergency contact's mobile telephone number.", "cellPhone"),
    field("contact.homePhone", "The emergency contact's home telephone number.", "homePhone"),
    field("contact.workPhone", "The emergency contact's work telephone number.", "workPhone"),
    field("contact.address1", "The emergency contact's street address line, if given.", "address1"),
    field("contact.city", "The emergency contact's city, if given.", "city"),
    field("contact.state", "The emergency contact's state, if given.", "state"),
    field("contact.postalCode", "The emergency contact's ZIP code, if given.", "postalCode"),
  ],
};

function sealForm(input: z.input<typeof OcrFormSpecSchema>): OcrFormSpec {
  const spec = OcrFormSpecSchema.parse(input);
  checkForm(spec);
  for (const entry of spec.fields) Object.freeze(entry);
  Object.freeze(spec.fields);
  return Object.freeze(spec);
}

export const OCR_FORMS: Readonly<Record<OcrFormType, OcrFormSpec>> = Object.freeze({
  oath: sealForm(OATH),
  "emergency-contact": sealForm(EMERGENCY_CONTACT),
  i9: sealForm(I9),
});

export const OCR_FORM_TYPES: readonly OcrFormType[] = Object.freeze(OcrFormTypeSchema.options);

{
  const owners = new Map<OcrPageKind, OcrFormType>();
  for (const formType of OCR_FORM_TYPES) {
    for (const kind of OCR_FORMS[formType].pageKinds) {
      const owner = owners.get(kind);
      if (owner !== undefined) {
        throw new Error(`page kind ${kind} is claimed by both ${owner} and ${formType}`);
      }
      owners.set(kind, formType);
    }
  }
}

export function ocrForm(formType: OcrFormType): OcrFormSpec {
  return OCR_FORMS[formType];
}

export function fieldOnPageKind(field: OcrFieldSpec, pageKind: OcrPageKind): boolean {
  return field.onPageKinds === null || field.onPageKinds.includes(pageKind);
}

export function declaredPaths(formType: OcrFormType): readonly OcrFieldPath[] {
  return OCR_FORMS[formType].fields.map(({ path }) => path).toSorted((left, right) => left.localeCompare(right));
}
