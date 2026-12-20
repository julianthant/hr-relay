import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { OathProfileSchema, OathSubjectSchema } from "./oath-signature.js";
import { readPolicy, OATH_SCENARIOS, oathProfileExample } from "./oath-contract.js";

export const UcpathReadOathProfile = defineTaskContract({ ...readPolicy, id: taskId("ucpath/read-oath-profile"), title: "Read Oath Signature dates",
  input: OathSubjectSchema, output: z.strictObject({ profile: OathProfileSchema }), scenarios: OATH_SCENARIOS, example: { profile: oathProfileExample } });
