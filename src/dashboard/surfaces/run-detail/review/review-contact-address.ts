import { collapseWhitespace, parseUsStateCode } from "../../../../models/fields/cell-coercion.js";
import type { OcrReviewRecord } from "../../../../models/ocr/review-record.js";
import { UcpathContactAddressFieldsSchema } from "../../../../models/systems/ucpath/emergency-contacts.js";
import { emergencyContactSelectionIssues } from "../../../../rules/ucpath/emergency-contact-selection.js";
import type { ReviewField } from "./review-record-model.js";

type Values = Readonly<Record<string, string>>;
const labels = { address1: "Address 1", address2: "Address 2", city: "City", state: "State", postalCode: "Postal code", country: "Country" } as const;
const keys = UcpathContactAddressFieldsSchema.keyof().options;
const formAddressKeys = ["address1", "city", "state", "postalCode"] as const;
const conflictPrompt = "Make Reviewed contact address match the address under Emergency Information or Employee.";
const modeKey = "contactAddress.kind";
const fieldKey = (key: string) => `contactAddress.fields.${key}`;

export class ContactAddressDraftIncomplete extends Error {
  constructor(code: "RUN_REVIEW_CONTACT_ADDRESS_MODE_REQUIRED" | "RUN_REVIEW_CONTACT_ADDRESS_CONFLICT", readonly prompt: string) {
    super(code);
  }
}

function requireAddressMode(): never {
  throw new ContactAddressDraftIncomplete("RUN_REVIEW_CONTACT_ADDRESS_MODE_REQUIRED", "Select the contact address mode.");
}

export function contactAddressPath(path: string): boolean {
  return path === modeKey || keys.some(key => path === fieldKey(key));
}

function readAddress(record: OcrReviewRecord, path: string): string {
  const answer = record.fields.answers.find(item => item.path === path);
  return answer?.state === "read" ? String(answer.value) : "";
}

function addressText(record: OcrReviewRecord, key: typeof keys[number], values: Values): string {
  const saved = record.contactAddress;
  const mode = values[modeKey];
  if (saved !== undefined && (mode === undefined || mode === saved.kind)) return saved.fields[key] ?? "";
  if (key === "country" || key === "address2") return "";
  const path = `${mode === "same-as-employee" ? "employee" : "contact"}.${key}`;
  return values[path] ?? readAddress(record, path);
}

function contradictoryAddress(record: Pick<OcrReviewRecord, "contactAddress" | "fields">): boolean {
  const address = record.contactAddress;
  if (address === undefined) return false;
  return formAddressKeys.some(key => {
    const contact = record.fields.answers.find(answer => answer.path === `contact.${key}`);
    const employee = record.fields.answers.find(answer => answer.path === `employee.${key}`);
    return contact?.state === "read" && contact.value !== address.fields[key]
      || address.kind === "same-as-employee" && employee?.state === "read" && employee.value !== address.fields[key];
  });
}

export function assertContactAddressRepair(values: Values, correction: Pick<OcrReviewRecord, "contactAddress" | "fields">): void {
  if (Object.keys(values).some(contactAddressPath) && contradictoryAddress(correction)) {
    throw new ContactAddressDraftIncomplete("RUN_REVIEW_CONTACT_ADDRESS_CONFLICT", conflictPrompt);
  }
}

function addressMode(record: OcrReviewRecord | undefined, draft: Values): string {
  return draft[modeKey] ?? (record === undefined || contradictoryAddress(record) ? "" : record.contactAddress?.kind ?? "");
}

export function editContactAddressDraft(record: OcrReviewRecord | undefined, draft: Values, key: string, value: string): Values {
  if (key !== modeKey) return draft;
  const previous = addressMode(record, draft);
  return previous === "" || previous === value ? draft : Object.fromEntries(Object.entries(draft).filter(([path]) => !contactAddressPath(path)));
}

export function contactAddressFields(record: OcrReviewRecord, draft: Values = {}): ReviewField[] {
  const section = "Reviewed contact address";
  const mode = addressMode(record, draft);
  return [{ key: modeKey, label: "Contact address mode", section, kind: "contact-address-mode", value: mode },
    ...keys.map(key => ({ key: fieldKey(key), label: labels[key], section,
      ...(key === "country" ? { description: "Match the country in UCPath, for example United States." } : {}),
      value: draft[fieldKey(key)] ?? addressText(record, key, draft), readOnly: mode === "" && record.contactAddress === undefined }))];
}

export function correctedContactAddress(record: OcrReviewRecord, values: Values): OcrReviewRecord["contactAddress"] {
  if (!Object.keys(values).some(contactAddressPath)) {
    if (contradictoryAddress(record) && Object.keys(values).some(path => /^(employee|contact)\.(address1|city|state|postalCode)$/u.test(path))) {
      requireAddressMode();
    }
    return record.contactAddress;
  }
  const kind = values[modeKey] ?? (contradictoryAddress(record) ? undefined : record.contactAddress?.kind);
  if (kind !== "explicit" && kind !== "same-as-employee") requireAddressMode();
  const fields = UcpathContactAddressFieldsSchema.parse(Object.fromEntries(keys.map(key => {
    const value = collapseWhitespace(values[fieldKey(key)] ?? addressText(record, key, values));
    return [key, value === "" ? null : key === "state" ? parseUsStateCode(value) ?? value : value];
  })));
  return { kind, fields };
}

function invalidContactMessage(record: OcrReviewRecord): string {
  if (record.contactAddress === undefined) return "Select and review the contact address mode.";
  if (contradictoryAddress(record)) return `${conflictPrompt} Select the address mode again.`;
  if (record.contactAddress.fields.country === null) return "Enter the contact address country.";
  return "Review the employee ID, contact details, relationship, and address.";
}

export function contactSelectionBlockers(selected: readonly OcrReviewRecord[]): ReadonlyMap<string, string> {
  const blockers = new Map<string, string>();
  const records = new Map(selected.map(record => [record.recordId, record]));
  for (const issue of emergencyContactSelectionIssues(selected)) {
    for (const id of issue.recordIds) {
      const record = records.get(id);
      if (record === undefined) throw new Error("RUN_REVIEW_RECORD_UNAVAILABLE");
      blockers.set(id, issue.code === "CONTACT_APPROVED_PLAN_CONFLICT"
        ? "Selected records for one employee specify different emergency contact changes. Correct or deselect the conflicting records."
        : invalidContactMessage(record));
    }
  }
  for (const record of selected) {
    const address = record.contactAddress;
    if (!blockers.has(record.recordId) && address !== undefined && formAddressKeys.every(key => address.fields[key] === null)) {
      blockers.set(record.recordId, "Enter the contact address.");
    }
  }
  return blockers;
}
