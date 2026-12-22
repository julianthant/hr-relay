import { ZodError } from "zod";
import type { OcrReviewRecord } from "../../models/ocr/review-record.js";
import { contactEffectIdentity, UcpathContactRefusedError } from "../../models/systems/ucpath/emergency-contacts.js";
import { approvedEmergencyContact, contactEffect, InvalidApprovedContactFieldError } from "./emergency-contact.js";

type RecordId = OcrReviewRecord["recordId"];
type SelectionIssue = {
  code: "CONTACT_APPROVED_FIELDS_INVALID" | "CONTACT_APPROVED_PLAN_CONFLICT";
  recordIds: readonly RecordId[];
};

export function emergencyContactSelectionIssues(records: readonly OcrReviewRecord[]): readonly SelectionIssue[] {
  const invalid: RecordId[] = [];
  const employees = new Map<string, { effects: Set<string>; recordIds: RecordId[] }>();
  for (const record of records) {
    try {
      const contact = approvedEmergencyContact(record);
      const effect = contactEffectIdentity(contactEffect(contact));
      const group = employees.get(contact.emplId) ?? { effects: new Set<string>(), recordIds: [] };
      group.effects.add(effect);
      group.recordIds.push(record.recordId);
      employees.set(contact.emplId, group);
    } catch (cause) {
      if (!(cause instanceof ZodError || cause instanceof InvalidApprovedContactFieldError
        || cause instanceof UcpathContactRefusedError && (cause.code === "address-choice-unresolved" || cause.code === "relationship-unmapped"))) throw cause;
      invalid.push(record.recordId);
    }
  }
  const conflicts = [...employees.values()].filter(group => group.effects.size > 1).flatMap(group => group.recordIds);
  const issues: SelectionIssue[] = [];
  if (invalid.length > 0) issues.push({ code: "CONTACT_APPROVED_FIELDS_INVALID", recordIds: invalid });
  if (conflicts.length > 0) issues.push({ code: "CONTACT_APPROVED_PLAN_CONFLICT", recordIds: conflicts });
  return issues;
}
