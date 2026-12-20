import { z } from "zod";
import { taskId, TaskIdSchema } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { OathProofSchema, OathTargetSchema, oathSignatureKey } from "./oath-signature.js";
import { subject, OATH_SCENARIOS, oathProofExample } from "./oath-contract.js";
import { OATH_REFUSAL_CODES } from "../../workflows/oath-signature/refusal.js";

export const UcpathSaveOathSignature = defineTaskContract({ id: taskId("ucpath/save-oath-signature"), title: "Save Oath Signature date", effect: "commit",
  errorCodes: ["saved-effect-mismatch", ...OATH_REFUSAL_CODES],
  input: OathTargetSchema, output: z.strictObject({ proof: OathProofSchema }),
  subject: { ...subject, requiredAt: "after-prepare-before-fence" }, scenarios: OATH_SCENARIOS,
  writeSafety: {
    completion: { kind: "save-verify", verify: { taskId: TaskIdSchema.parse("ucpath/verify-oath-signature"), effect: "read" }, proofSchema: OathProofSchema,
      proofFromOutput: (output: { proof: z.output<typeof OathProofSchema> }) => output.proof,
      effectIdentity: ({ emplId, signatureDate }: z.output<typeof OathProofSchema>) => ({ emplId, signatureDate }),
      proofFromPresentProbe: ({ proof }: { proof: z.output<typeof OathProofSchema> }) => proof,
      outputFromProof: (proof: z.output<typeof OathProofSchema>) => ({ proof }) },
    idempotency: { probe: { taskId: TaskIdSchema.parse("ucpath/match-oath-signature"), effect: "read" }, key: oathSignatureKey,
      repeat: "forbidden",
      recoveryAbsence: { kind: "operator-only", reason: "Oath Signature Save has no accepted live recovery-absence authority." } },
  }, example: { proof: oathProofExample } });
