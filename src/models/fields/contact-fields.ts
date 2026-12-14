import { z } from "zod";
import { collapseWhitespace, parseUsStateCode } from "./cell-coercion.js";
import { auditedText, emailCoercer, phoneCoercer, refuse, textCoercer, TextSchema } from "./field-coercers.js";
import { defineCanonicalField } from "./field-definition.js";

const PostalCodeSchema = z.string().regex(/^\d{5}(?:-\d{4})?$/, "postal code must be XXXXX or XXXXX-XXXX");
const UsStateCodeSchema = z.string().regex(/^[A-Z]{2}$/, "state must be a two-letter USPS code");
const PhoneDigitsSchema = z.string().regex(/^\d{7,15}$/, "phone must be 7–15 digits");
const EmailSchema = z.email();

export const contactFields = Object.freeze({
  email: defineCanonicalField({
    id: "email",
    label: "Email",
    schema: EmailSchema,
    coerce: emailCoercer("email"),
    aliases: ["Email", "Email Address", "E-mail"],
    examples: ["staff@example.org"],
    classification: "direct-identifier",
    redactTransform: "digest",
    evidence: "resolved",
  }),
  workEmail: defineCanonicalField({
    id: "workEmail",
    label: "Work Email",
    schema: EmailSchema,
    coerce: emailCoercer("workEmail"),
    aliases: ["Work Email", "Business Email", "Campus Email"],
    examples: ["staff@example.org"],
    classification: "direct-identifier",
    redactTransform: "digest",
    evidence: "resolved",
  }),
  personalEmail: defineCanonicalField({
    id: "personalEmail",
    label: "Personal Email",
    schema: EmailSchema,
    coerce: emailCoercer("personalEmail"),
    aliases: ["Personal Email", "Home Email"],
    examples: ["casefixture@example.com"],
    classification: "direct-identifier",
    redactTransform: "digest",
    evidence: "resolved",
  }),
  cellPhone: defineCanonicalField({
    id: "cellPhone",
    label: "Cell Phone",
    schema: PhoneDigitsSchema,
    coerce: phoneCoercer("cellPhone"),
    aliases: ["Cell Phone", "Mobile", "Mobile Phone", "Cell"],
    examples: ["8585550134", "(858) 555-0134"],
    classification: "direct-identifier",
    redactTransform: "last4",
    evidence: "resolved",
  }),
  homePhone: defineCanonicalField({
    id: "homePhone",
    label: "Home Phone",
    schema: PhoneDigitsSchema,
    coerce: phoneCoercer("homePhone"),
    aliases: ["Home Phone", "Home Telephone"],
    examples: ["8585550134"],
    classification: "direct-identifier",
    redactTransform: "last4",
    evidence: "resolved",
  }),
  workPhone: defineCanonicalField({
    id: "workPhone",
    label: "Work Phone",
    schema: PhoneDigitsSchema,
    coerce: phoneCoercer("workPhone"),
    aliases: ["Work Phone", "Business Phone", "Office Phone"],
    examples: ["8585550134"],
    classification: "direct-identifier",
    redactTransform: "last4",
    evidence: "resolved",
  }),
  address1: defineCanonicalField({
    id: "address1",
    label: "Street Address",
    schema: TextSchema,
    coerce: textCoercer("address1"),
    aliases: ["Street", "Address", "Address 1", "Address Line 1", "Street Address"],
    examples: ["9500 Gilman Dr"],
    classification: "direct-identifier",
    redactTransform: "digest",
    evidence: "resolved",
  }),
  address2: defineCanonicalField({
    id: "address2",
    label: "Address Line 2",
    schema: TextSchema,
    coerce: textCoercer("address2"),
    aliases: ["Address 2", "Address Line 2", "Apt", "Unit"],
    examples: ["Apt 4B"],
    classification: "direct-identifier",
    redactTransform: "digest",
    evidence: "resolved",
  }),
  city: defineCanonicalField({
    id: "city",
    label: "City",
    schema: TextSchema,
    coerce: textCoercer("city"),
    aliases: ["City", "Town"],
    examples: ["La Jolla"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    evidence: "resolved",
  }),
  state: defineCanonicalField({
    id: "state",
    label: "State",
    schema: UsStateCodeSchema,
    coerce: (raw, location) => {
      const code = parseUsStateCode(raw);
      if (code === null) refuse(location, "state", raw, "is not a US state code or state name");
      return code;
    },
    aliases: ["State", "State/Province", "ST"],
    examples: ["CA", "California"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    evidence: "resolved",
  }),
  postalCode: defineCanonicalField({
    id: "postalCode",
    label: "Postal Code",
    schema: PostalCodeSchema,
    coerce: (raw, location) => {
      const value = collapseWhitespace(raw).replace(/\s/g, "");
      if (!/^\d{5}(?:-\d{4})?$/.test(value)) {
        refuse(location, "postalCode", raw, "is not a US ZIP (XXXXX or XXXXX-XXXX)");
      }
      return value;
    },
    aliases: ["Zip", "ZIP Code", "Postal", "Postal Code", "Zipcode"],
    examples: ["92093", "92093-0021"],
    classification: "direct-identifier",
    redactTransform: "last4",
    evidence: "resolved",
  }),
  country: defineCanonicalField({
    id: "country",
    label: "Country",
    schema: TextSchema,
    coerce: textCoercer("country"),
    aliases: ["Country"],
    examples: ["US", "United States"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    evidence: "resolved",
  }),
  relationship: auditedText({
    id: "relationship",
    label: "Relationship",
    aliases: ["Relationship", "Relation", "Contact Relationship"],
    examples: ["Mother", "Parent"],
    classification: "sensitive-hr",
    redactTransform: "digest",
    auditNote:
      "legacy carries the raw form text and maps it to the UCPath dropdown at runtime; the emergency-contact "
      + "migration owns that closed mapping and must supply the enumerated shape",
  }),
});
