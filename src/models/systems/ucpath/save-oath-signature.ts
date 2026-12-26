import { z } from "zod";
import { matchesExactPersonName } from "../../../rules/matching/name-match.js";
import { taskId, TaskIdSchema } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { savedObservationSource, type SavedRecordIdentity } from "../../task/write-safety.js";
import { UcpathReadOathProfile } from "./read-oath-profile.js";
import { OathProofSchema, OathTargetSchema, oathSignatureKey } from "./oath-signature.js";
import { subject, OATH_SCENARIOS, oathProofExample } from "./oath-contract.js";
import { OATH_REFUSAL_CODES } from "../../workflows/oath-signature/refusal.js";

function identifyOathDate(emplId: string, signatureDate: string): SavedRecordIdentity {
  return ["ucpath", "oath-signature", emplId, signatureDate];
}

export const UcpathSaveOathSignature = defineTaskContract({ id: taskId("ucpath/save-oath-signature"), title: "Save Oath Signature date", effect: "commit", launch: { state: "live" },
  errorCodes: ["saved-effect-mismatch", ...OATH_REFUSAL_CODES],
  input: OathTargetSchema, output: z.strictObject({ proof: OathProofSchema }),
  subject: { ...subject, requiredAt: "after-prepare-before-fence" }, scenarios: OATH_SCENARIOS,
  writeSafety: {
    savedRecovery: { membership: "complete-and-stable",
      identify: ({ emplId, signatureDate }: z.output<typeof OathProofSchema>) => identifyOathDate(emplId, signatureDate),
      observations: [savedObservationSource(UcpathReadOathProfile.output, ({ profile }) => profile.observation === "persisted"
        ? profile.dates.map(date => identifyOathDate(profile.emplId, date)) : [])] },
    completion: { kind: "save-verify", verify: { taskId: TaskIdSchema.parse("ucpath/verify-oath-signature"), effect: "read" }, proofSchema: OathProofSchema,
      proofFromOutput: (output: { proof: z.output<typeof OathProofSchema> }) => output.proof,
      effectIdentity: ({ emplId, signatureDate }: z.output<typeof OathProofSchema>) => ({ emplId, signatureDate }),
      proofFromPresentProbe: ({ proof }: { proof: z.output<typeof OathProofSchema> }) => proof,
      outputFromProof: (proof: z.output<typeof OathProofSchema>) => ({ proof }) },
    matchesRetainedProof: (input, proof) => input.emplId === proof.emplId && input.signatureDate === proof.signatureDate
      && matchesExactPersonName(proof.profile.displayedName, input.expectedName),
    idempotency: { probe: { taskId: TaskIdSchema.parse("ucpath/match-oath-signature"), effect: "read" }, key: oathSignatureKey,
      repeat: "forbidden",
      recoveryAbsence: { kind: "unprovable", reason: "An empty Oath Signature row cannot prove that a previous Save failed." } },
  }, example: { proof: oathProofExample } });
