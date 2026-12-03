import { z } from "zod";
import { PERSON_LOOKUP_EXAMPLE_EID } from "../person-lookup/input.js";
import { UcpathContactEffectSchema, UcpathOtherPhoneSchema } from "../../systems/ucpath/emergency-contacts.js";
import { UcpathExactTransactionInput, UcpathExactTransactionResult } from "../../systems/ucpath/read-exact-transaction.js";
import type { EntryRule, InputRunSurface } from "../../workflow/ingress.js";
import { UcpathCheckInput as UcpathCheckJobRowInput, UcpathCheckResultSchema, UcpathCheckUnresolvedPerson } from "./read-job-row.js";

export const UcpathCheckTransactionInput = UcpathExactTransactionInput.extend({ checkKind: z.literal("transaction") });
export const UcpathCheckEmergencyContactsInput = UcpathCheckJobRowInput.extend({ checkKind: z.literal("emergency-contacts") });
export const UcpathCheckInput = z.discriminatedUnion("checkKind", [
  UcpathCheckJobRowInput, UcpathCheckTransactionInput, UcpathCheckEmergencyContactsInput,
]);
const checkedContact = UcpathContactEffectSchema.omit({ primary: true }).extend({
  phone: z.strictObject({ type: z.literal("Primary"), number: UcpathContactEffectSchema.shape.phone.unwrap() }).nullable(),
  otherPhones: z.array(UcpathOtherPhoneSchema),
});
const contactOutcomes = [
  z.strictObject({ state: z.literal("contacts-on-file"), contacts: z.array(checkedContact).min(1) }),
  z.strictObject({ state: z.literal("no-contacts") }),
] as const;
export const UcpathCheckEmergencyContactsResult = z.discriminatedUnion("state", [
  ...contactOutcomes, ...UcpathCheckUnresolvedPerson,
]);
export const UcpathCheckResult = z.discriminatedUnion("state", [
  ...UcpathCheckResultSchema.options,
  ...UcpathExactTransactionResult.options,
  ...contactOutcomes,
]);

export const ucpathCheckJobRowExample = { emplId: PERSON_LOOKUP_EXAMPLE_EID, checkKind: "job-row" } as const;
export const ucpathCheckTransactionExample = {
  emplId: PERSON_LOOKUP_EXAMPLE_EID, checkKind: "transaction", transactionNumber: "T1234567",
} as const;
export const ucpathCheckEmergencyContactsExample = {
  emplId: PERSON_LOOKUP_EXAMPLE_EID, checkKind: "emergency-contacts",
} as const;

const checkKind = (text: z.input<typeof UcpathCheckInput>["checkKind"]) => ({ field: "checkKind", value: { kind: "text", text } } as const);
const jobRowRule = { when: { kind: "pattern", pattern: "eid" }, emit: "emplId" } as const;
const transactionRule = {
  when: { kind: "pattern", pattern: "ucpath-transaction" }, emit: "emplId", secondCapture: "transactionNumber",
  constants: [checkKind("transaction")],
} satisfies EntryRule;
const emergencyContactsRule = {
  when: { kind: "pattern", pattern: "ucpath-emergency-contacts" }, emit: "emplId",
  constants: [checkKind("emergency-contacts")],
} satisfies EntryRule;
const jobRowExample = {
  key: "job-row", label: "Check a job row", text: ucpathCheckJobRowExample.emplId,
  note: "Reads job status and termination date.",
};
const transactionExample = {
  key: "transaction", label: "Check a transaction",
  text: [PERSON_LOOKUP_EXAMPLE_EID, ucpathCheckTransactionExample.transactionNumber].join(" "),
  note: "Reads whether the transaction was saved, its status and the date shown as Requested in UCPath.",
};
const emergencyContactsExample = {
  key: "emergency-contacts", label: "Check emergency contacts",
  text: `${PERSON_LOOKUP_EXAMPLE_EID} emergency-contacts`,
  note: "Reads the emergency contacts on file.",
};

export const ucpathCheckJobRowSurface = {
  assistantOnly: true,
  placeholder: "Enter one employee ID to check the current job row",
  parser: {
    split: { kind: "whole-text" }, rules: [jobRowRule],
    constants: [checkKind("job-row")], unmatched: "Enter one employee ID.",
  },
  examples: [jobRowExample],
} satisfies InputRunSurface;

export const ucpathCheckTransactionSurface = {
  assistantOnly: true,
  placeholder: "Enter an employee ID followed by the UCPath transaction number",
  parser: {
    split: { kind: "whole-text" }, rules: [transactionRule],
    unmatched: "Enter an employee ID followed by a UCPath transaction number (T followed by at least six digits).",
  },
  examples: [transactionExample],
} satisfies InputRunSurface;

export const ucpathCheckEmergencyContactsSurface = {
  ...ucpathCheckJobRowSurface,
  placeholder: "Enter one employee ID to check emergency contacts",
  parser: {
    ...ucpathCheckJobRowSurface.parser,
    constants: [checkKind("emergency-contacts")],
  },
  examples: [{ ...emergencyContactsExample, text: PERSON_LOOKUP_EXAMPLE_EID }],
} satisfies InputRunSurface;

export const ucpathCheckInputRunSurface = {
  ...ucpathCheckJobRowSurface,
  placeholder: "Enter an employee ID, with an optional UCPath transaction number or emergency-contacts",
  parser: {
    ...ucpathCheckJobRowSurface.parser,
    rules: [jobRowRule, transactionRule, emergencyContactsRule],
    unmatched: "Enter one employee ID, followed optionally by a UCPath transaction number (T followed by at least six digits) or emergency-contacts.",
  },
  examples: [jobRowExample, transactionExample, emergencyContactsExample],
} satisfies InputRunSurface;
