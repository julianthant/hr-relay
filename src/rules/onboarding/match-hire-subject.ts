import type { z } from "zod";
import { HireSubjectSchema, OnboardingMatchHireSubject } from "../../models/workflows/onboarding/match-hire-subject.js";
import type { SearchPersonMatchOutputSchema } from "../../models/systems/ucpath/search-person-match.js";
import { CatalogedError } from "../../models/failures/cataloged-error.js";
import { isHireNameForm } from "../ucpath/hire-name.js";

const normalizedName = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

type Match = z.output<typeof SearchPersonMatchOutputSchema>;

function assertClassifiedMatch(match: Match): void {
  if (match.hits.length === 0) {
    if (match.confirmed.length !== 0 || match.dropped.length !== 0) throw new Error("UCPath match confirmation has no originating hit");
    return;
  }
  if (new Set(match.hits.map(hit => hit.emplId)).size !== match.hits.length) throw new Error("UCPath Search/Match returned duplicate person IDs");
  for (const observation of [...match.confirmed, ...match.dropped]) {
    if (!match.hits.some(hit => hit.emplId === observation.emplId && normalizedName(hit.name) === normalizedName(observation.name))) {
      throw new Error("UCPath confirmation names a person outside its search hits");
    }
  }
  const decisions = [...match.confirmed, ...match.dropped].map(hit => hit.emplId);
  if (new Set(decisions).size !== decisions.length || decisions.length !== match.hits.length) {
    throw new Error("UCPath confirmation did not classify every person exactly once");
  }
}

export type HireReviewChoices = Readonly<{
  newHire: boolean;
  existing: readonly Readonly<{ emplId: Match["hits"][number]["emplId"]; name: string; confirmedBy: "person-org" | "operator"; reason?: string }>[];
}>;

export function hireReviewChoices(mode: "new-hire" | "rehire", match: Match, hire: Readonly<{ firstName: string; middleName: string; lastName: string }>): HireReviewChoices {
  assertClassifiedMatch(match);
  return {
    newHire: mode === "new-hire" && match.confirmed.length === 0,
    existing: match.confirmed.length > 0
      ? match.confirmed.map(({ emplId, name }) => ({ emplId, name, confirmedBy: "person-org" as const }))
      : match.dropped.filter(({ name }) => isHireNameForm(hire, name)).map(({ emplId, name, reason }) => ({ emplId, name, confirmedBy: "operator" as const, reason })),
  };
}

export function matchHireSubject(input: z.output<typeof OnboardingMatchHireSubject.input>): z.infer<typeof HireSubjectSchema> {
  const { mode, firstName, lastName, ssnSearched, match } = OnboardingMatchHireSubject.input.parse(input);
  assertClassifiedMatch(match);
  if (match.hits.length === 0) {
    if (mode === "rehire") throw new Error("Concurrent hire requires an existing UCPath person");
    return { state: "new-hire", candidateEids: [] };
  }
  const person = match.confirmed[0];
  const exact = match.hits.length === 1 && match.confirmed.length === 1 && person !== undefined
    && normalizedName(person.name) === normalizedName(`${lastName}, ${firstName}`);
  if (!exact) return { state: "review-required", candidates: match.hits };
  if (ssnSearched && mode === "new-hire") throw new CatalogedError("ONBOARDING_REHIRE_REQUIRED", { disposition: "refused", retryable: false, wireText: "catalog" });
  if (ssnSearched) return { state: "existing-person", person, matchedBy: "name-dob-ssn" };
  return mode === "rehire" ? { state: "review-required", candidates: match.hits } : { state: "existing-person", person };
}
