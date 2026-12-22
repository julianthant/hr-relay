import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { OathProfileSchema, OathTargetSchema } from "./oath-signature.js";
import { subject, OATH_SCENARIOS, oathProfileExample } from "./oath-contract.js";
import { OATH_REFUSAL_CODES } from "../../workflows/oath-signature/refusal.js";

export const UcpathStageOathSignature = defineTaskContract({ id: taskId("ucpath/stage-oath-signature"), title: "Prepare Oath Signature date", effect: "prepare",
  errorCodes: OATH_REFUSAL_CODES,
  input: OathTargetSchema, output: z.strictObject({ profile: OathProfileSchema, stagedPageState: z.literal("ucpath.oath.profile-ready") }),
  subject: { ...subject, requiredAt: "after-prepare-before-fence" }, scenarios: OATH_SCENARIOS, checkpoint: "in-memory-only",
  example: { profile: OathProfileSchema.parse({ ...oathProfileExample, observation: "staged", dates: ["2026-11-01"], explicitEmpty: false }), stagedPageState: "ucpath.oath.profile-ready" } });
