import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { ContractFieldPathSchema, defineTaskContract } from "../../task/task-contract.js";
import { SCT_DISPLAYED_NAME, SCT_STAGED_STATE, SctStaged, SctTarget } from "../../ui/ucpath-salary-cost-transfer.js";

export const SctPhaseInput = z.strictObject({ expectedName: z.string().min(1), target: SctTarget });
export const stagedSubject = {
  kind: "person", expected: { fromInput: ContractFieldPathSchema.parse("expectedName"), identity: "name" },
  observe: SCT_DISPLAYED_NAME, match: "normalized-exact-name", requiredAt: "after-prepare-before-fence",
} as const;
export const StageSctPhase = defineTaskContract({
  id: taskId("ucpath/stage-sct-phase"), title: "Check transfer before saving", effect: "prepare",
  input: SctPhaseInput, output: SctStaged, errorCodes: ["subject-mismatch", "staged-value-mismatch", "BROWSER_SCREENSHOT_CAPTURE_FAILED"],
  subject: stagedSubject, checkpoint: "in-memory-only", scenarios: ["salary-cost-transfer/submitted"],
  example: { stagedPageState: SCT_STAGED_STATE, phase: "draft", targetDigest: "2".repeat(64) },
});
