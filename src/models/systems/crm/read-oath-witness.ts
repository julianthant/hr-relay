import { PERSON_LOOKUP_EXAMPLE_EID } from "../../workflows/person-lookup/input.js";
import { z } from "zod";
import { DateOnlySchema, EidSchema, taskId } from "../../../rules/identity/ids.js";
import { ContractFieldPathSchema, defineTaskContract } from "../../task/task-contract.js";
import { CRM_ONBOARDING_DISPLAYED_EID } from "../../ui/crm-onboarding.js";
import { OATH_REFUSAL_CODES } from "../../workflows/oath-signature/refusal.js";

export const CrmOathWitnessSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("no-record"), emplId: EidSchema }),
  z.strictObject({ state: z.literal("not-signed"), emplId: EidSchema, displayedName: z.string().min(1), employmentDate: DateOnlySchema }),
  z.strictObject({ state: z.literal("signed"), emplId: EidSchema, displayedName: z.string().min(1), employmentDate: DateOnlySchema,
    signatureDate: DateOnlySchema, signatureTime: z.string().min(1), recordId: z.string().min(1) }),
]);
export type CrmOathWitness = z.output<typeof CrmOathWitnessSchema>;
export const CrmReadOathWitness = defineTaskContract({ id: taskId("crm/read-oath-witness"), title: "Check CRM Oath Signature history", effect: "read",
  errorCodes: OATH_REFUSAL_CODES,
  input: z.strictObject({ emplId: EidSchema, expectedName: z.string().min(1).optional() }), output: CrmOathWitnessSchema,
  subject: { kind: "person", expected: { fromInput: ContractFieldPathSchema.parse("emplId"), identity: "eid" },
    observe: CRM_ONBOARDING_DISPLAYED_EID, match: "normalized-exact-eid", requiredAt: "before-subject-read" },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" },
  scenarios: ["oath-signature/crm"], example: { state: "no-record", emplId: PERSON_LOOKUP_EXAMPLE_EID } });
