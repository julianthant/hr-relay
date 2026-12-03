import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { UcpathContactSubjectSchema, example, freshness, provenance, subject } from "./contact-contract.js";
import { UCPATH_CONTACT_REFUSAL_CODES, UcpathContactsWithOtherPhonesSchema } from "./emergency-contacts.js";

export const UcpathReadContactsWithOtherPhones = defineTaskContract({
  id: taskId("ucpath/read-contacts-with-other-phones"), title: "Read Emergency Contacts and Other Phone Numbers", effect: "read",
  input: UcpathContactSubjectSchema,
  output: z.strictObject({ contacts: UcpathContactsWithOtherPhonesSchema }),
  errorCodes: UCPATH_CONTACT_REFUSAL_CODES,
  subject: { ...subject, requiredAt: "before-subject-read" }, freshness, provenance,
  scenarios: ["ucpath-check/emergency-contacts"],
  example: { contacts: UcpathContactsWithOtherPhonesSchema.parse(example.contacts) },
});
