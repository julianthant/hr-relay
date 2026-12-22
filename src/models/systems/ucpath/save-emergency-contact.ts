import { z } from "zod";
import { taskId,TaskIdSchema } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { emergencyContactIdempotencyKey,proofExample,subject,writeScenarios } from "./contact-contract.js";
import {
contactEffectIdentity, UcpathContactEffectProofSchema,
UcpathContactWriteTargetSchema, UCPATH_CONTACT_REFUSAL_CODES
} from "./emergency-contacts.js";
export const UcpathSaveEmergencyContact = defineTaskContract({
  id: taskId("ucpath/save-emergency-contact"), title: "Save Emergency Contact", effect: "commit",
  input: UcpathContactWriteTargetSchema, output: z.strictObject({ proof: UcpathContactEffectProofSchema }),
  errorCodes: ["CONTACT_SAVE_UNAVAILABLE", "saved-effect-mismatch", ...UCPATH_CONTACT_REFUSAL_CODES], subject: { ...subject, requiredAt: "after-prepare-before-fence" }, scenarios: writeScenarios,
  writeSafety: {
    completion: { kind: "save-verify", verify: { taskId: TaskIdSchema.parse("ucpath/verify-emergency-contact-plan"), effect: "read" },
      proofSchema: UcpathContactEffectProofSchema, proofFromOutput: (output: { proof: z.output<typeof UcpathContactEffectProofSchema> }) => output.proof,
      effectIdentity: ({ emplId, effect, contacts }: z.output<typeof UcpathContactEffectProofSchema>) => ({
        emplId, effect: contactEffectIdentity(effect),
        contacts: contacts.rows.filter(row => row.kind === "contact").map(row => contactEffectIdentity(row.effect)).sort(),
      }),
      proofFromPresentProbe: ({ proof }: { proof: z.output<typeof UcpathContactEffectProofSchema> }) => proof, outputFromProof: (proof: z.output<typeof UcpathContactEffectProofSchema>) => ({ proof }) },
    currentPresence: {
      scope: "prior-run", failureCode: "WRITE_COMMITTED_EFFECT_ABSENT", mismatchCode: "SAVED_EFFECT_MISMATCH",
      matches: (retained: z.output<typeof UcpathContactEffectProofSchema>, observed: z.output<typeof UcpathContactEffectProofSchema>) =>
        retained.emplId === observed.emplId && contactEffectIdentity(retained.effect) === contactEffectIdentity(observed.effect),
    },
    idempotency: { probe: { taskId: TaskIdSchema.parse("ucpath/match-emergency-contact-plan"), effect: "read" }, key: emergencyContactIdempotencyKey,
      recoveryAbsence: { kind: "operator-only", reason: "Contact Save has no accepted live saved-effect recovery authority." } },
  }, example: { proof: proofExample },
});
