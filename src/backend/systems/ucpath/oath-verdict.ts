import { OathProofSchema, oathSignatureKey, type OathTarget, type OathProfile } from "../../../models/systems/ucpath/oath-signature.js";
import { OathVerdictSchema } from "../../../models/systems/ucpath/oath-contract.js";
import { UCPATH_OATH_DISPLAYED_EID } from "../../../models/ui/ucpath-oath-signature.js";
import { oathProfileState } from "../../../rules/ucpath/oath-signature.js";
import { redactedEvidenceId } from "../../../rules/redaction/redaction.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { deriveIdempotencyKeyDigest } from "../../../rules/write-safety/write-safety.js";

export function oathSignatureVerdict(input: OathTarget, profile: OathProfile) {
  if (profile.observation !== "persisted") return OathVerdictSchema.parse({ state: "unknown", reason: "The Oath Signature row has not been reloaded from UCPath.", observedAt: profile.observedAt });
  const state = oathProfileState(profile, input);
  if (state === "present") {
    const { dates, ...observed } = profile;
    return OathVerdictSchema.parse({ state, proof: OathProofSchema.parse({
      kind: "ucpath-oath-signature", emplId: observed.emplId, signatureDate: dates[0],
      profile: { ...observed, date: dates[0], dateCount: dates.length }, source: "reopened-person-profile",
    }) });
  }
  const key = oathSignatureKey(input);
  return OathVerdictSchema.parse({ state: "absent", evidence: {
    idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", key), source: UCPATH_OATH_DISPLAYED_EID,
    sourceState: profile.pageStateId, observedAt: profile.observedAt, queryDigest: sha256Hex(key),
    evidenceRef: `observation:${redactedEvidenceId("ucpath-oath-profile", [input.emplId, input.signatureDate, profile.observedAt])}`,
  } });
}
