import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { ContractFieldPathSchema, defineTaskContract } from "../../task/task-contract.js";
import { CompensationStagedSchema, CompensationTargetSchema, COMPENSATION_STAGED } from "../../ui/ucpath-compensation.js";
import { UCPATH_PAYPATH_DISPLAYED_NAME } from "../../ui/ucpath-paypath.js";
import { compensationTargetExample } from "./match-compensation.js";

export const compensationSubject = { kind: "person", expected: { fromInput: ContractFieldPathSchema.parse("expectedName"), identity: "name" },
  observe: UCPATH_PAYPATH_DISPLAYED_NAME, match: "normalized-exact-name", requiredAt: "after-prepare-before-fence" } as const;
export const UcpathStageCompensation = defineTaskContract({ id: taskId("ucpath/stage-compensation"), title: "Prepare compensation transaction", effect: "prepare",
  input: CompensationTargetSchema, output: z.strictObject({ staged: CompensationStagedSchema, stagedPageState: z.literal(COMPENSATION_STAGED) }),
  errorCodes: ["unexpected-page-state", "staged-value-mismatch", "BROWSER_SCREENSHOT_CAPTURE_FAILED"], subject: compensationSubject,
  checkpoint: "in-memory-only", scenarios: ["comp-update/transaction"],
  example: { stagedPageState: COMPENSATION_STAGED, staged: { pageStateId: COMPENSATION_STAGED, target: compensationTargetExample,
    displayedName: "Lee, Jordan", observedAt: "2026-08-03T18:00:00.000Z" } },
});
