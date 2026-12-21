import { PERSON_LOOKUP_EXAMPLE_EID } from "../../workflows/person-lookup/input.js";
import { probeVerdictSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { ContractFieldPathSchema } from "../../task/task-contract.js";
import { UCPATH_OATH_DISPLAYED_EID } from "../../ui/ucpath-oath-signature.js";
import { OathProfileSchema, OathProofSchema } from "./oath-signature.js";
import { OATH_REFUSAL_CODES } from "../../workflows/oath-signature/refusal.js";

export const subject = { kind: "person", expected: { fromInput: ContractFieldPathSchema.parse("emplId"), identity: "eid" },
  observe: UCPATH_OATH_DISPLAYED_EID, match: "normalized-exact-eid" } as const;
export const readPolicy = { effect: "read", subject: { ...subject, requiredAt: "before-subject-read" },
  errorCodes: OATH_REFUSAL_CODES,
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" } } as const;
export const OATH_SCENARIOS = ["oath-signature/saved", "oath-signature/existing", "oath-signature/conflict", "oath-signature/dry-run", "oath-signature/unknown"];
export const OathVerdictSchema = probeVerdictSchema(OathProofSchema);
const profileExample = { emplId: PERSON_LOOKUP_EXAMPLE_EID, displayedName: "Example, Alex",
  pageStateId: "ucpath.oath.profile-ready", observation: "persisted", observedAt: "2026-11-01T12:00:00.000Z" };
export const oathProfileExample = OathProfileSchema.parse({ ...profileExample, dates: [], explicitEmpty: true });
export const oathProofExample = OathProofSchema.parse({ kind: "ucpath-oath-signature", emplId: PERSON_LOOKUP_EXAMPLE_EID, signatureDate: "2026-11-01",
  profile: { ...profileExample, explicitEmpty: false, date: "2026-11-01", dateCount: 1 }, source: "reopened-person-profile" });
