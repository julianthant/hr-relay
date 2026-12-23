import { PERSON_LOOKUP_EXAMPLE_EID } from "../person-lookup/input.js";
import { z } from "zod";
import { taskId, EidSchema } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { oathPlanPolicy } from "./read-signature-plan.js";
import { OathSkipReasonSchema } from "./result.js";

const skipped = z.strictObject({ emplId: EidSchema, reason: OathSkipReasonSchema });
export const ReadSkippedOathSignature = defineTaskContract({ ...oathPlanPolicy, id: taskId("workflow:oath-signature/read-skipped-signature"),
  title: "Record skipped Oath Signature signer", input: skipped, output: skipped.extend({ disposition: z.literal("skipped") }),
  example: { disposition: "skipped", emplId: PERSON_LOOKUP_EXAMPLE_EID, reason: "no-crm-record" } });
