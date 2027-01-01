import type { CrmDiscoveredRecord } from "../../../../models/systems/crm/search-onboarding-records.js";
import { CrmDownloadIssue, CrmIdocsBytesSchema, CrmIdocsReadInputSchema, type CrmIdocsBytes } from "../../../../models/systems/crm/documents.js";
import { crmDocumentIndices, matchesCrmDocumentSubject, sameCrmDocumentIdentity } from "../../../../rules/crm-doc-download/documents.js";
import { CrmHireDataSchema, type CrmHireData } from "../../../../models/systems/crm/read-hire-data.js";
import {
  ReadOnboardingDatesOutputSchema,
  type ReadOnboardingDatesOutput,
} from "../../../../models/systems/crm/read-onboarding-dates.js";
import {
  ReadOnboardingRecordOutputSchema,
  type ReadOnboardingRecordOutput,
} from "../../../../models/systems/crm/read-onboarding-record.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import {
  CRM_ONBOARDING_DISPLAYED_EID,
  CrmSubjectBindingSchema,
} from "../../../../models/ui/crm-onboarding.js";
import type { CrmOnboardingDriver } from "../../../../models/ui/crm-onboarding.js";

function documentReads(documents: readonly CrmIdocsBytes[] | undefined): Pick<CrmOnboardingDriver, "findDocumentRecord" | "readIdocs"> {
  return {
    async findDocumentRecord(subject) {
      const matches = documents?.filter(value => matchesCrmDocumentSubject(subject, value.identity));
      if (matches?.length !== 1) throw new Error("CRM fixture requires one explicit matching document identity");
      return CrmIdocsBytesSchema.parse(matches[0]).identity;
    },
    async readIdocs(raw) {
      const request = CrmIdocsReadInputSchema.parse(raw);
      const matches = documents?.filter(value => value.identity.recordId === request.recordId);
      if (matches?.length !== 1) throw new Error("CRM fixture requires explicit identity-bound iDocs data");
      const selected = CrmIdocsBytesSchema.parse(matches[0]);
      if (!sameCrmDocumentIdentity(selected.identity, request) || !matchesCrmDocumentSubject(request.subject, selected.identity)) {
        throw new CrmDownloadIssue("identity", "CRM document identity mismatch");
      }
      return CrmIdocsBytesSchema.parse({ ...selected, documents: crmDocumentIndices(selected.totalDocuments, request.docIndices).map(index => {
        const document = selected.documents.find(value => value.index === index);
        if (document === undefined) throw new Error("CRM fixture has no bytes for the selected document");
        return document;
      }) });
    },
  };
}

function subjectBinding(eid: string, observed: string | undefined, displayed: boolean) {
  return CrmSubjectBindingSchema.parse(displayed
    ? { state: "displayed-record", observationId: CRM_ONBOARDING_DISPLAYED_EID, expectedEid: eid, observedEid: observed ?? eid }
    : { state: "absent-query", expectedEid: eid, queriedEid: eid });
}

export function createDeterministicCrmOnboardingDriver(input: Readonly<{
  record: ReadOnboardingRecordOutput;
  hireData?: CrmHireData;
  documents?: readonly CrmIdocsBytes[];
  discovery?: readonly CrmDiscoveredRecord[];
  dates: ReadOnboardingDatesOutput;
  recordObservedEid?: string;
  datesObservedEid?: string;
  datesBindingState?: "displayed-record" | "absent-query";
}>): CrmOnboardingDriver {
  const record = ReadOnboardingRecordOutputSchema.parse(input.record);
  const dates = ReadOnboardingDatesOutputSchema.parse(input.dates);
  const documents = input.documents?.map(value => CrmIdocsBytesSchema.parse(value));
  const recordObservedEid = input.recordObservedEid === undefined
    ? undefined
    : EidSchema.parse(input.recordObservedEid);
  const datesObservedEid = input.datesObservedEid === undefined
    ? undefined
    : EidSchema.parse(input.datesObservedEid);
  const driver: CrmOnboardingDriver = {
    async readOathWitness() { throw new Error("CRM fixture requires explicit Oath Signature witness history"); },
    system: "crm" as const,
    ...documentReads(documents),
    async readHireData() {
      if (input.hireData === undefined) throw new Error("CRM fixture requires explicit hire data");
      return CrmHireDataSchema.parse(input.hireData);
    },
    async searchOnboardingRecords() {
      if (input.discovery !== undefined) return [...input.discovery];
      throw new Error("CRM fixture requires explicit discovery records");
    },
    async verifyOnboardingRecord(request) { return request; },
    async readOnboardingRecord(request) {
      return {
        binding: subjectBinding(request.eid, recordObservedEid, record.state === "found"),
        output: record,
      };
    },
    async readOnboardingDates(request) {
      if (request.name === undefined) return { binding: { state: "not-read", expectedEid: request.eid }, output: { emplId: request.eid, state: "no-confident-record", employmentDate: null, oathDate: null, reason: "No confident CRM record" } };
      return {
        binding: subjectBinding(request.eid, datesObservedEid, input.datesBindingState !== "absent-query"),
        output: dates,
      };
    },
  };
  return Object.freeze(driver);
}
