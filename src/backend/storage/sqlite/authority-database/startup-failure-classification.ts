import type { RuntimeAdmission } from "../../admission/admission.js";
import { AuthorityFormatUnsupportedError, type StartupFailureClassification } from "../authority-errors.js";
import { LocalizedRunDamageUnprovedError } from "../authority-run-damage.js";
import { readStartupFailureEvidence } from "./registered-person-startup.js";

export function classifyStartupFailure(machine: RuntimeAdmission, profileId: string): StartupFailureClassification {
  return classifyStartupEvidence(readStartupFailureEvidence(machine, profileId));
}

function classifyStartupEvidence(evidence: ReturnType<typeof readStartupFailureEvidence>): StartupFailureClassification {
  switch (evidence.kind) {
    case "missing": return { kind: "missing" };
    case "shared-damage": return { kind: "damaged" };
    case "localized": return { kind: "localized-run-damage" };
    case "intact": return evidence.missingRunSearch ? { kind: "missing-run-search-projection" } : { kind: "intact" };
    case "unproved": throw new LocalizedRunDamageUnprovedError(evidence.reason, evidence.cause);
    case "version-skew": return { kind: "version-skew", error: new AuthorityFormatUnsupportedError("STORAGE_PROFILE_FORMAT_UNSUPPORTED", { cause: evidence.cause }) };
  }
}
