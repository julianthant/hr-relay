import { createDeterministicI9Driver } from "../../../src/backend/systems/i9/driver/fake.js";
import { deterministicHireOperations } from "../../../src/backend/systems/ucpath/driver/hire-fake.js";
import { CrmReadHireData } from "../../../src/models/systems/crm/read-hire-data.js";
import { SearchPersonMatchOutputSchema } from "../../../src/models/systems/ucpath/search-person-match.js";
import { UCPATH_HIRE_SUBJECT } from "../../../src/models/ui/ucpath-hire.js";
import type { Clock } from "../../../src/rules/time/clock.js";
import { healthyCrmDriver, healthyUcpathDriver, sessionFactoryHarness } from "./executor-sessions.js";
import { JOURNEY_NAMESAKE, JOURNEY_OTHER_PERSON } from "./onboarding-journey-data.js";

const UNCONFIRMED_MATCH = SearchPersonMatchOutputSchema.parse({ hits: [JOURNEY_NAMESAKE, JOURNEY_OTHER_PERSON], confirmed: [], dropped: [
  { ...JOURNEY_NAMESAKE, reason: "Date of birth is not shown" },
  { ...JOURNEY_OTHER_PERSON, reason: "Last name does not match" },
] });

export function onboardingJourneySessions(clock: Clock) {
  const now = clock.now().toISOString();
  const i9 = createDeterministicI9Driver({ lookup: { i9Status: "not-found", signerName: "" }, now });
  const hire = deterministicHireOperations({ now });
  return sessionFactoryHarness({
    crm: () => ({ ...healthyCrmDriver(), readHireData: async (input: { email: string }) => ({ ...CrmReadHireData.example, requestedEmail: input.email }) }),
    ucpath: () => {
      const base = healthyUcpathDriver();
      return { ...base, ...hire, searchPersonMatch: async () => UNCONFIRMED_MATCH,
        read: async (id: Parameters<typeof base.read>[0]) => id === UCPATH_HIRE_SUBJECT ? hire.readHireSubject() : base.read(id) };
    },
    i9: () => i9,
  });
}
