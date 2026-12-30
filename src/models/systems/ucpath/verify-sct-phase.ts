import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { SctDraftProof } from "../../ui/ucpath-salary-cost-transfer.js";
import { selectionExample } from "../../workflows/salary-cost-transfer/read-selection.js";
import { sctRead } from "./match-sct-phase.js";

export const draftExample = SctDraftProof.parse({ phase: "draft", draftId: "SCT900001", selection: selectionExample,
  displayedName: selectionExample.expectedName, status: "Initiated", observedAt: selectionExample.payroll.observedAt });
export const VerifySctPhase = defineTaskContract({
  ...sctRead, id: taskId("ucpath/verify-sct-phase"), title: "Verify the saved transfer action",
  example: { state: "present", proof: draftExample },
});
