import { z } from "zod";
import { TaskIdSchema, taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { CompensationProofSchema, CompensationTargetSchema, type CompensationProof } from "../../ui/ucpath-compensation.js";
import { compensationKey, compensationProofExample } from "./match-compensation.js";
import { compensationSubject } from "./stage-compensation.js";

const output = z.strictObject({ receipt: CompensationProofSchema });
export const UcpathSubmitCompensation = defineTaskContract({ id: taskId("ucpath/submit-compensation"), title: "Submit compensation transaction", effect: "commit",
  input: CompensationTargetSchema, output, errorCodes: ["unexpected-page-state"], subject: compensationSubject, scenarios: ["comp-update/transaction"],
  writeSafety: { completion: { kind: "save-verify", verify: { taskId: TaskIdSchema.parse("ucpath/verify-compensation"), effect: "read" },
    proofSchema: CompensationProofSchema, proofFromOutput: (value: z.output<typeof output>) => value.receipt,
    proofFromPresentProbe: ({ proof }: { proof: CompensationProof }) => proof, outputFromProof: (proof: CompensationProof) => ({ receipt: proof }) },
  idempotency: { repeat: "forbidden", key: compensationKey, probe: { taskId: TaskIdSchema.parse("ucpath/match-compensation"), effect: "read" },
    recoveryAbsence: { kind: "unprovable", reason: "A NEW PayPath form cannot prove absence of a prior compensation submission; an independent linked saved-detail read is required" } } },
  example: { receipt: compensationProofExample },
});
