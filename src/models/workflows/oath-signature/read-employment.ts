import { PERSON_LOOKUP_EXAMPLE_EID } from "../person-lookup/input.js";
import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { SearchPersonOrgOutputSchema } from "../../systems/ucpath/search-person-org.js";
import { OathTargetSchema } from "../../systems/ucpath/oath-signature.js";
import { oathPlanPolicy } from "./read-signature-plan.js";

export const ReadOathEmployment = defineTaskContract({ ...oathPlanPolicy, id: taskId("workflow:oath-signature/read-employment"),
  title: "Confirm signer employment", input: z.strictObject({ target: OathTargetSchema, employment: SearchPersonOrgOutputSchema }),
  output: OathTargetSchema, example: { emplId: PERSON_LOOKUP_EXAMPLE_EID, expectedName: "Example, Alex", signatureDate: "2026-11-01" } });
