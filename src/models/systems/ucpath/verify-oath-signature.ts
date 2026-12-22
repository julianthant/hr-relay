import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { OathTargetSchema } from "./oath-signature.js";
import { readPolicy, OATH_SCENARIOS, OathVerdictSchema, oathProofExample } from "./oath-contract.js";

export const UcpathVerifyOathSignature = defineTaskContract({ ...readPolicy, id: taskId("ucpath/verify-oath-signature"), title: "Verify saved Oath Signature date",
  input: OathTargetSchema, output: OathVerdictSchema, scenarios: OATH_SCENARIOS,
  example: { state: "present", proof: oathProofExample } });
