import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { I9ProfileProofSchema } from "../../../src/models/ui/i9-creation.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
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

export function onboardingJourneySessions(clock: Clock, folder: string) {
  const now = clock.now().toISOString();
  const i9 = createDeterministicI9Driver({ lookup: { i9Status: "not-found", signerName: "" }, now });
  const hire = deterministicHireOperations({ now });
  if (folder !== "-") simulateLostSave(folder, clock, i9, hire);
  return sessionFactoryHarness({
    crm: () => ({ ...healthyCrmDriver(), readHireData: async (input: { email: string }) => ({ ...CrmReadHireData.example,
      requestedEmail: input.email, personalEmail: input.email, fields: { ...CrmReadHireData.example.fields, email: input.email } }) }),
    ucpath: () => {
      const base = healthyUcpathDriver();
      return { ...base, ...hire, searchPersonMatch: async () => UNCONFIRMED_MATCH,
        read: async (id: Parameters<typeof base.read>[0]) => id === UCPATH_HIRE_SUBJECT ? hire.readHireSubject() : base.read(id) };
    },
    i9: () => i9,
  });
}

export function onboardingControls(folder: string) {
  const saves = join(folder, "profile-saves");
  return {
    loseNext: (save: "profile" | "hire") => writeFileSync(join(folder, "lose-" + save), ""),
    reveal: () => renameSync(join(folder, "hidden-profile"), join(folder, "visible-profile")),
    saves: () => existsSync(saves) ? readFileSync(saves, "utf8").length : 0,
  };
}

function simulateLostSave(folder: string, clock: Clock, i9: ReturnType<typeof createDeterministicI9Driver>, hire: ReturnType<typeof deterministicHireOperations>) {
  const save = i9.saveProfile.bind(i9), probe = i9.probeProfile.bind(i9), submit = hire.submitHire.bind(hire);
  i9.saveProfile = async capability => {
    appendFileSync(join(folder, "profile-saves"), "1");
    const proof = await save(capability);
    if (!existsSync(join(folder, "lose-profile"))) return proof;
    rmSync(join(folder, "lose-profile"));
    writeFileSync(join(folder, "hidden-profile"), JSON.stringify(proof));
    i9.profiles.length = 0;
    throw new Error("Synthetic lost profile response");
  };
  i9.probeProfile = async input => {
    const visible = join(folder, "visible-profile");
    if (existsSync(visible)) i9.profiles.splice(0, i9.profiles.length, I9ProfileProofSchema.parse(JSON.parse(readFileSync(visible, "utf8"))));
    const result = await probe(input);
    return result.state === "absent" ? { ...result, evidence: { ...result.evidence, observedAt: IsoInstantSchema.parse(clock.now().toISOString()) } } : result;
  };
  hire.submitHire = async capability => {
    const proof = await submit(capability);
    if (!existsSync(join(folder, "lose-hire"))) return proof;
    rmSync(join(folder, "lose-hire"));
    hire.rows.length = i9.profiles.length = 0;
    throw new Error("Synthetic lost hire response");
  };
}
