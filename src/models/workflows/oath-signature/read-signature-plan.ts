import { PERSON_LOOKUP_EXAMPLE_EID } from "../person-lookup/input.js";
import { z } from "zod";
import { taskId, EidSchema } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { CrmOathWitnessSchema } from "../../systems/crm/read-oath-witness.js";
import { OathTargetSchema } from "../../systems/ucpath/oath-signature.js";
import { OathSignatureInputSchema } from "./input.js";
import { OATH_REFUSAL_CODES } from "./refusal.js";
import { OathSkipReasonSchema } from "./result.js";

const OathSignaturePlanSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("ready"), target: OathTargetSchema }),
  z.strictObject({ state: z.literal("skipped"), emplId: EidSchema, reason: OathSkipReasonSchema }),
]);
export const oathPlanPolicy = { effect: "read", subject: { kind: "none", reason: "Derives a date-bound signer plan from authenticated identity and employment evidence." },
  errorCodes: OATH_REFUSAL_CODES,
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "derived" },
  scenarios: ["oath-signature/crm", "oath-signature/conflict"] } as const;
export const ReadOathSignaturePlan = defineTaskContract({ ...oathPlanPolicy, id: taskId("workflow:oath-signature/read-signature-plan"),
  title: "Plan verified Oath Signature date", input: z.strictObject({ signer: OathSignatureInputSchema, witness: CrmOathWitnessSchema }),
  output: OathSignaturePlanSchema, example: { state: "ready", target: { emplId: PERSON_LOOKUP_EXAMPLE_EID, expectedName: "Example, Alex", signatureDate: "2026-11-01" } } });
