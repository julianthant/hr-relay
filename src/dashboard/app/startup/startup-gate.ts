import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import { readyPeopleSentence } from "../../../models/failures/error-catalog-profile.js";
import type { PublicProfileState } from "../../../models/profiles/public-profile.js";

export function startupFailureSentence(profile: PublicProfileState | undefined, failed: boolean, refusal: string | undefined): string | undefined {
  if (profile === undefined && failed) return operatorFailureSentence("PROFILE_AUTHORITY_UNAVAILABLE");
  if (profile?.state === "error") return operatorFailureSentence(profile.code);
  if (refusal === undefined) return undefined;
  if (refusal === "PROFILE_MULTIPLE_PEOPLE" && profile?.state === "refused") {
    const count = Number.parseInt(profile.message ?? "", 10);
    if (Number.isSafeInteger(count) && count > 1 && profile.message === readyPeopleSentence(count)) return profile.message;
  }
  return operatorFailureSentence(refusal);
}
