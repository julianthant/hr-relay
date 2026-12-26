import type { UcpathContactEffect, UcpathContactSet } from "../../models/systems/ucpath/emergency-contacts.js";
import { contactEffects, normalizedName } from "./emergency-contact.js";

const addressFields = [
  ["address1", "address line 1"], ["address2", "address line 2"], ["city", "city"],
  ["state", "state"], ["postalCode", "postal code"], ["country", "country"],
] as const;
const fields = ["address choice", ...addressFields.map(([, label]) => label), "relationship", "phone", "primary contact"] as const;
type Field = typeof fields[number];

const next = ". Check UCPath, then answer again.";
const missing = `UCPath does not show this contact, and the contact list changed since the save${next}`;
const others = `UCPath shows this contact, but the other contacts changed since the save${next}`;
const duplicate = `UCPath shows this contact more than once${next}`;

function differentFields(expected: UcpathContactEffect, actual: UcpathContactEffect): Field[] {
  const differences: Field[] = [];
  if (expected.address.kind !== actual.address.kind) differences.push("address choice");
  const left = expected.address.kind === "unspecified" ? undefined : expected.address.fields;
  const right = actual.address.kind === "unspecified" ? undefined : actual.address.fields;
  for (const [key, label] of addressFields) {
    if ((left?.[key] ?? null) !== (right?.[key] ?? null)) differences.push(label);
  }
  if (expected.relationship !== actual.relationship) differences.push("relationship");
  if (expected.phone !== actual.phone) differences.push("phone");
  if (expected.primary !== actual.primary) differences.push("primary contact");
  return differences;
}

function fieldMessage(labels: readonly Field[]) {
  if (labels.length === 0) return others;
  const list = labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
  return `UCPath shows this contact with a different ${list}${next}`;
}

export function contactDifference(expected: UcpathContactEffect, contacts: UcpathContactSet) {
  const name = normalizedName(expected.name);
  const matches = contactEffects(contacts).filter(effect => normalizedName(effect.name) === name);
  if (matches.length > 1) return duplicate;
  return matches[0] === undefined ? missing : fieldMessage(differentFields(expected, matches[0]));
}

export function contactDifferenceMessage(taskId: string, message: string) {
  if (taskId !== "ucpath/save-emergency-contact") return undefined;
  if (message === missing || message === duplicate) return message;
  const canonical = fieldMessage(fields.filter(label => message.includes(label)));
  return message === canonical ? canonical : undefined;
}
