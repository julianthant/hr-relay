import { recordBrowserAction } from "../../src/backend/systems/browser-shared/action-notes.js";
import { CrmRecordIdentityDriftError } from "../../src/models/systems/crm/search-onboarding-records.js";
import { SearchPersonMatchOutputSchema } from "../../src/models/systems/ucpath/search-person-match.js";
import { SearchPersonOrgOutputSchema } from "../../src/models/systems/ucpath/search-person-org.js";
import { CRM_ONBOARDING_DISPLAYED_EID, CrmOnboardingDatesReadSchema, type CrmOnboardingDriver } from "../../src/models/ui/crm-onboarding.js";
import type { UcpathStoreDriver } from "../../src/models/ui/ucpath-driver.js";
import type { BrowserDriver } from "../../src/workflow-kit/task.js";
import { SAMPLE_PACE_MS, type PreviewWait } from "./interactive-pacing.js";
import { crmRecords, previewPerson, ucpathCandidate, type PreviewPerson } from "./interactive-people.js";
import type { FailsThisTime } from "./interactive-scratch.js";

type PreviewDriverContext = Readonly<{ wait: PreviewWait; failsThisTime: FailsThisTime; live: AbortSignal }>;

function supportedOnly<Driver extends BrowserDriver>(driver: Driver): Driver {
  return new Proxy(driver, {
    get(target, key): unknown {
      if (typeof key === "symbol" || key === "then" || key in target) return Reflect.get(target, key);
      return () => { throw new Error(`The seeded ${target.system} session does not support ${key}.`); };
    },
  });
}

async function search({ wait, live }: PreviewDriverContext, person: PreviewPerson, page: string): Promise<void> {
  recordBrowserAction("opened", page);
  await wait(person.script === "slow" ? SAMPLE_PACE_MS.slowRead : SAMPLE_PACE_MS.read, live);
}

async function searchUcpath(context: PreviewDriverContext, person: PreviewPerson, page: string): Promise<boolean> {
  await search(context, person, page);
  if (person.script === "fails-first" && context.failsThisTime(person.emplId)) throw new Error("The seeded UCPath search timed out.");
  return person.script !== "absent";
}

export function ucpathPreviewDriver(context: PreviewDriverContext): BrowserDriver {
  const driver: Pick<UcpathStoreDriver, "system" | "searchPersonOrg" | "searchPersonMatch"> = {
    system: "ucpath",
    async searchPersonOrg(input, retainAssignments) {
      if (retainAssignments) throw new Error("The seeded ucpath session does not support assignment searches.");
      const person = previewPerson(input.kind === "by-eid" ? { eid: input.emplId } : { name: input.name });
      if (!await searchUcpath(context, person, "ucpath.person-org.summary")) {
        const searchName = input.kind === "by-eid" ? input.emplId : input.name;
        return SearchPersonOrgOutputSchema.parse({ results: [], selection: { status: "not-found", selected: null, candidateEids: [], searchName } });
      }
      const candidate = ucpathCandidate(person);
      return SearchPersonOrgOutputSchema.parse({
        results: [candidate], selection: { status: "resolved", selected: candidate, candidateEids: [candidate.emplId] },
      });
    },
    async searchPersonMatch(input) {
      const person = previewPerson({ name: `${input.lastName}, ${input.firstName}` });
      const found = await searchUcpath(context, person, "ucpath.match.search");
      const hits = found ? [{ emplId: person.emplId, name: person.name }] : [];
      return SearchPersonMatchOutputSchema.parse({ hits, confirmed: hits, dropped: [] });
    },
  };
  return supportedOnly(driver);
}

export function crmPreviewDriver(context: PreviewDriverContext): BrowserDriver {
  const readRecord = async (): Promise<void> => {
    recordBrowserAction("opened", "crm.onboarding.record");
    await context.wait(SAMPLE_PACE_MS.read, context.live);
  };
  const driver: Pick<CrmOnboardingDriver, "system" | "searchOnboardingRecords" | "verifyOnboardingRecord" | "readOnboardingDates"> = {
    system: "crm",
    async searchOnboardingRecords(input) {
      const person = previewPerson(input);
      await search(context, person, "crm.onboarding.search");
      return crmRecords(person);
    },
    async verifyOnboardingRecord(record) {
      await readRecord();
      const current = crmRecords(previewPerson({ eid: record.emplId })).find(candidate => candidate.recordId === record.recordId);
      if (current?.name !== record.name) throw new CrmRecordIdentityDriftError();
      return current;
    },
    async readOnboardingDates({ eid, name }) {
      const absent = { emplId: eid, state: "no-confident-record", employmentDate: null, oathDate: null, reason: "No confident CRM record" };
      if (name === undefined) return CrmOnboardingDatesReadSchema.parse({ binding: { state: "not-read", expectedEid: eid }, output: absent });
      await readRecord();
      const record = crmRecords(previewPerson({ eid }))[0];
      if (record === undefined) {
        return CrmOnboardingDatesReadSchema.parse({ binding: { state: "absent-query", expectedEid: eid, queriedEid: eid }, output: absent });
      }
      return CrmOnboardingDatesReadSchema.parse({
        binding: { state: "displayed-record", observationId: CRM_ONBOARDING_DISPLAYED_EID, expectedEid: eid, observedEid: record.emplId },
        output: { emplId: record.emplId, state: "read", employmentDate: "2026-09-01", oathDate: "2026-08-25", reason: "" },
      });
    },
  };
  return supportedOnly(driver);
}
