import { CANONICAL_FIELDS } from "../../src/models/fields/registry.js";
import { CrmReadHireData } from "../../src/models/systems/crm/read-hire-data.js";
import { UcpathReadHireFindings } from "../../src/models/systems/ucpath/read-hire-findings.js";
import { ucpathHireSearchDigest } from "../../src/models/ui/ucpath-hire.js";
import { OnboardingCanonicalValueSchema } from "../../src/models/workflows/onboarding/input.js";
import { OnboardingMatchHireSubject } from "../../src/models/workflows/onboarding/match-hire-subject.js";
import { OnboardingReadHirePlan } from "../../src/models/workflows/onboarding/read-hire-plan.js";
import { OnboardingReadOtherHires } from "../../src/models/workflows/onboarding/read-other-hires.js";
import { OnboardingReadI9Lookup } from "../../src/models/workflows/onboarding/read-i9-lookup.js";
import { OnboardingReadI9ProfilePlan } from "../../src/models/workflows/onboarding/read-i9-profile-plan.js";
import { OnboardingReadWritePlan } from "../../src/models/workflows/onboarding/read-write-plan.js";
import { readI9ProfilePlan, readOnboardingI9Lookup } from "../../src/rules/onboarding/i9-profile.js";
import { matchHireSubject } from "../../src/rules/onboarding/match-hire-subject.js";
import { readOtherHires } from "../../src/rules/onboarding/other-hires.js";
import { readHirePlan } from "../../src/rules/onboarding/read-hire-plan.js";
import { readOnboardingWritePlan } from "../../src/rules/onboarding/write-plan.js";
import { usDay, type SampleFacts, type SampleOutputs } from "./sample-facts.js";

function rosterName(input: unknown): Readonly<{ first: string; last: string }> {
  const { roster } = OnboardingCanonicalValueSchema.parse(input);
  if (roster.state !== "resolved") throw new Error("sample-onboarding-roster-row-missing");
  const { legalName } = roster.row.references;
  const words = legalName.split(/,?\s+/u);
  const [first, last] = legalName.includes(",") ? words.reverse() : words;
  if (last === undefined || first === undefined) throw new Error("sample-onboarding-roster-name-incomplete");
  return { first, last };
}

function exampleSsn(): string {
  const [digits] = CANONICAL_FIELDS.ssn.examples;
  if (digits === undefined) throw new Error("sample-ssn-example-missing");
  return digits.replace(/^(\d{3})(\d{2})(\d{4})$/u, "$1-$2-$3");
}

function hireData(bound: unknown, { input, dayBefore }: SampleFacts) {
  const { email } = CrmReadHireData.input.parse(bound);
  const { example } = CrmReadHireData, { first, last } = rosterName(input);
  return { ...example, requestedEmail: email, personalEmail: email, recordFirstName: first, recordLastName: last,
    fields: { ...example.fields, firstName: first, lastName: last, email, ssn: exampleSsn(),
      effectiveDate: usDay(dayBefore(-14)), expectedJobEndDate: usDay(dayBefore(-200)) } };
}

function existingPerson(_bound: unknown, { input, emplId }: SampleFacts) {
  const { first, last } = rosterName(input), person = { emplId, name: `${last}, ${first}` };
  return { hits: [person], confirmed: [person], dropped: [] };
}

function noHireFindings(bound: unknown, { observedAt }: SampleFacts) {
  return { ...UcpathReadHireFindings.example, queryDigest: ucpathHireSearchDigest(UcpathReadHireFindings.input.parse(bound).employee), observedAt };
}

export const onboardingOutputs: SampleOutputs = {
  "crm-source": hireData, "hire-plan": bound => readHirePlan(OnboardingReadHirePlan.input.parse(bound)), "ucpath-source": existingPerson,
  "hire-subject": bound => matchHireSubject(OnboardingMatchHireSubject.input.parse(bound)),
  "i9-lookup": bound => readOnboardingI9Lookup(OnboardingReadI9Lookup.input.parse(bound)), "hire-findings": noHireFindings,
  "other-hires": bound => readOtherHires(OnboardingReadOtherHires.input.parse(bound)),
  "write-plan": bound => readOnboardingWritePlan(OnboardingReadWritePlan.input.parse(bound)),
  "i9-profile-plan": bound => readI9ProfilePlan(OnboardingReadI9ProfilePlan.input.parse(bound)),
};
