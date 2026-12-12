import { z } from "zod";
import { UcpathApprovalStatusSchema } from "../ui/ucpath-ss-smart-hr.js";
import { DateOnlySchema } from "../../rules/identity/ids.js";
import { auditedText, dateCoercer, textCoercer } from "./field-coercers.js";
import { defineCanonicalField } from "./field-definition.js";
import { LEGACY_LOOSE_WIDTH } from "./position-fields.js";

export const employmentFields = Object.freeze({
  effectiveDate: defineCanonicalField({
    id: "effectiveDate",
    label: "Effective Date",
    schema: DateOnlySchema,
    coerce: dateCoercer("effectiveDate"),
    aliases: ["Effective Date", "Eff Date", "Effective"],
    examples: ["07/01/2026", "2026-07-01"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    evidence: "resolved",
  }),
  hireDate: defineCanonicalField({
    id: "hireDate",
    label: "Hire Date",
    schema: DateOnlySchema,
    coerce: dateCoercer("hireDate"),
    aliases: ["Hire Date", "First Day of Service", "Start Date", "Employment Date"],
    examples: ["07/01/2026"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    evidence: "resolved",
  }),
  separationDate: defineCanonicalField({
    id: "separationDate",
    label: "Separation Date",
    schema: DateOnlySchema,
    coerce: dateCoercer("separationDate"),
    aliases: ["Separation Date", "Sep Date", "Termination Date"],
    examples: ["08/15/2026"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    evidence: "resolved",
  }),
  lastDayWorked: defineCanonicalField({
    id: "lastDayWorked",
    label: "Last Day Worked",
    schema: DateOnlySchema,
    coerce: dateCoercer("lastDayWorked"),
    aliases: ["Last Day Worked", "LDW", "Last Day"],
    examples: ["08/14/2026"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    evidence: "resolved",
  }),
  signatureDate: defineCanonicalField({
    id: "signatureDate",
    label: "Signature Date",
    schema: DateOnlySchema,
    coerce: dateCoercer("signatureDate"),
    aliases: ["Signature Date", "Date Signed", "Oath Date", "Signed"],
    examples: ["07/21/2026"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    evidence: "resolved",
  }),
  kualiDocId: auditedText({
    id: "kualiDocId",
    label: "Kuali Document Number",
    aliases: ["Kuali Doc", "Kuali Document", "Doc ID", "Document Number", "Form #"],
    examples: ["4489"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote:
      "the rebuild has verified Kuali document numbers only as the level-1 heading text of the documents it has "
      + "opened; no reviewed width exists for the identifier itself",
  }),
  terminationType: auditedText({
    id: "terminationType",
    label: "Termination Type",
    aliases: ["Termination Type", "Separation Reason", "Reason"],
    examples: ["Accepted Another Job"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote:
      "legacy maps this free text to a UCPath reason code through a fuzzy fallback chain the rebuild will not "
      + "port; the separations migration owns the closed mapping",
  }),
  i9ProfileId: defineCanonicalField({
    id: "i9ProfileId", label: "I-9 Profile ID", schema: z.string().regex(/^[1-9]\d*$/u),
    coerce: textCoercer("i9ProfileId"), aliases: ["I-9 Profile ID", "Tracker Profile ID", "I9 Profile", "I-9 profile", "I9 profile number", "I-9 profile number", "I9 ID"],
    examples: ["900001"], classification: "direct-identifier", redactTransform: "last4", evidence: "resolved",
  }),
  transactionApprovalStatus: defineCanonicalField({
    id: "transactionApprovalStatus", label: "Transaction Approval Status", schema: UcpathApprovalStatusSchema,
    coerce: textCoercer("transactionApprovalStatus"), aliases: ["Transaction Approval Status", "Approval Status"],
    examples: ["Pending", "Approved"], classification: "safe-diagnostic", redactTransform: "allow", evidence: "resolved",
  }),
  transactionNumber: auditedText({
    id: "transactionNumber",
    label: "Transaction Number",
    aliases: ["Transaction Number", "Txn #", "Transaction #"],
    examples: ["01234567"],
    classification: "safe-diagnostic",
    redactTransform: "allow",
    auditNote: LEGACY_LOOSE_WIDTH,
  }),
});
