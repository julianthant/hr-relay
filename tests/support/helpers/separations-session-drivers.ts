import assert from "node:assert/strict";
import { searchPersonOrgWithPagePort, type PersonOrgSearchPageOutcome } from "../../../src/backend/systems/ucpath/driver/person-org-operation.js";
import { UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON } from "../../../src/models/ui/ucpath-smart-hr-termination.js";
import { createDeterministicKualiDriver, createKualiFakeWorld } from "../../../src/backend/systems/kuali/driver/fake.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../src/backend/systems/ucpath/driver/fake.js";
import { createDeterministicUcpathSmartHrWorldDriver, createUcpathSmartHrFakeWorld } from "../../../src/backend/systems/ucpath/driver/smart-hr-fake.js";
import { KUALI_SEPARATION_FORM_TYPE } from "../../../src/models/ui/kuali-separation-document.js";
import { UCPATH_PERSON_ORG_DETAIL_READY, UCPATH_PERSON_ORG_DETAIL_SCREEN, UCPATH_PERSON_ORG_DISPLAYED_EID, UCPATH_PERSON_ORG_SEARCH_READY,
  UCPATH_PERSON_ORG_SEARCH_SCREEN } from "../../../src/models/ui/ucpath-person-org.js";
import type { Clock } from "../../../src/rules/time/clock.js";
import { FINALIZATION_JOB_SUMMARY_READ, FINALIZATION_NAME_SEARCH_OUTPUT } from "./kuali-finalization-data.js";
import { COMPOSITION_ACTION_ID, COMPOSITION_DOCUMENT, COMPOSITION_DOCUMENT_NAME, COMPOSITION_EID, COMPOSITION_LAST_DAY_WORKED, COMPOSITION_RECEIPT,
  COMPOSITION_SEPARATION_DATE, COMPOSITION_UCPATH_NAME } from "./separations-composition-data.js";

const EFFECTIVE_DAY = "2026-06-20";

export const KRONOS_DONE_BY_HAND = { step: "kronos-timecard", facts: { lastDayWorked: COMPOSITION_LAST_DAY_WORKED, separationDate: COMPOSITION_SEPARATION_DATE } };

function separationDocument(documentEid: string) {
  const kuali = createKualiFakeWorld({ actionId: COMPOSITION_ACTION_ID, documentNumber: COMPOSITION_DOCUMENT, displayedEid: COMPOSITION_EID });
  kuali.separationForm = { formType: KUALI_SEPARATION_FORM_TYPE, employeeName: COMPOSITION_DOCUMENT_NAME, eid: documentEid, employeeType: "Student",
    studentTitleCode: "4921 - STDT 2", division: "Campus Dining and Retail", location: "Synthetic Hall", terminationType: "Move out of Area",
    lastDayWorked: COMPOSITION_LAST_DAY_WORKED, separationDate: COMPOSITION_SEPARATION_DATE, additionalComments: "", requestAcknowledged: false,
    timekeeperName: "", timekeeperComments: "", terminationEffectiveDate: "", department: "- - -", payrollTitleCode: "", payrollTitle: "",
    submittedTerminationTemplate: false, transactionNumber: "", finalPay: null };
  return kuali;
}

export function createSeparationsSessionDrivers(clock: Clock, documentEid: string = COMPOSITION_EID) {
  const kuali = separationDocument(documentEid);
  const ucpath = createUcpathSmartHrFakeWorld({ emplId: COMPOSITION_EID, displayedName: COMPOSITION_UCPATH_NAME, nextTransactionId: COMPOSITION_RECEIPT });
  const personScreens: readonly unknown[] = [UCPATH_PERSON_ORG_SEARCH_SCREEN, UCPATH_PERSON_ORG_DETAIL_SCREEN];
  const personStates: readonly unknown[] = [UCPATH_PERSON_ORG_SEARCH_READY, UCPATH_PERSON_ORG_DETAIL_READY];
  const jobDates: (string | undefined)[] = [];
  return { kuali, ucpath, jobDates,
    kualiDriver: () => createDeterministicKualiDriver(kuali, clock),
    ucpathDriver() {
      const person = createDeterministicUcpathPersonOrgDriver(FINALIZATION_NAME_SEARCH_OUTPUT, FINALIZATION_JOB_SUMMARY_READ);
      const filing = createDeterministicUcpathSmartHrWorldDriver(ucpath, () => clock.now());
      return { ...person,
        async readJobSummary(input: Parameters<typeof person.readJobSummary>[0]) {
          jobDates.push(input.asOf);
          const read = await person.readJobSummary(input);
          if (input.asOf === EFFECTIVE_DAY && read.state === "read") {
            for (const job of read.summary.jobRows) job.positionNumber = { state: "present", value: ucpath.effectivePosition };
          }
          return read;
        },
        scanTerminationTransactions: filing.scanTerminationTransactions, stageTermination: filing.stageTermination,
        stagePendingTerminationSweep: filing.stagePendingTerminationSweep,
        commit: (id: never, capability: never) => filing.commit(id, capability),
        goto: (next: never) => personScreens.includes(next) ? person.goto(next) : filing.goto(next),
        waitFor: (stateId: never) => personStates.includes(stateId) ? person.waitFor(stateId) : filing.waitFor(stateId),
        read: (id: never) => id === UCPATH_PERSON_ORG_DISPLAYED_EID ? person.read(id) : filing.read(id) };
    } };
}

export type SeparationSessionOptions = Readonly<{ documentEid?: string; searchOutcome?: PersonOrgSearchPageOutcome; beforeKualiFinalization?: () => void;
    missingEffectiveJob?: boolean;
    beforeScan?: (input: { effectiveDate?: string }) => void;
    loseTermination?: () => boolean; personMissing?: () => boolean; onJobSummary?: () => string | undefined }>;

type Searches = Parameters<ReturnType<typeof createDeterministicUcpathPersonOrgDriver>["searchPersonOrg"]>[0][];

export function createReferenceSeparationsSessions(clock: Clock, options: SeparationSessionOptions) {
  const drivers = createSeparationsSessionDrivers(clock, options.documentEid);
  const searches: Searches = [];
  const sessionDrivers = {
    kuali: () => {
      const driver = drivers.kualiDriver();
      return { ...driver, stageSeparationFinalization: (input: Parameters<typeof driver.stageSeparationFinalization>[0]) => {
        options.beforeKualiFinalization?.();
        return driver.stageSeparationFinalization(input);
      } };
    },
    ucpath: () => referenceUcpathDriver(drivers, options, searches),
  };
  return { ...drivers, searches, sessionDrivers };
}

export function seedHypotheticalPendingSweep(ucpath: ReturnType<typeof createUcpathSmartHrFakeWorld>) {
  const transactionId = "T009000777";
  ucpath.rows.push({ transactionId, emplId: COMPOSITION_EID, action: "TER", approvalStatus: "Pending", startDate: "06/15/2026",
    displayedName: COMPOSITION_UCPATH_NAME });
  ucpath.employmentRecords.push({ transactionId, emplRecord: "0", positionNumber: "40012345" });
  ucpath.hypotheticalPendingGridIds = [transactionId];
  return transactionId;
}

export function referenceUcpathDriver(drivers: ReturnType<typeof createSeparationsSessionDrivers>, options: SeparationSessionOptions, searches: Searches) {
  const driver = drivers.ucpathDriver();
  return { ...driver,
    scanTerminationTransactions: (input: Parameters<typeof driver.scanTerminationTransactions>[0]) => {
      options.beforeScan?.(input);
      return driver.scanTerminationTransactions(input);
    },
    commit: async (id: never, capability: never) => {
      if (id !== UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON || options.loseTermination?.() !== true) return driver.commit(id, capability);
      drivers.ucpath.events.push(`commit:${UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON}`);
      throw new Error("Synthetic lost UCPath submission");
    },
    readJobSummary: async (input: Parameters<typeof driver.readJobSummary>[0]) => {
      if (options.personMissing?.() === true || (input.asOf === EFFECTIVE_DAY && options.missingEffectiveJob)) {
        return { state: "employee-not-found" as const, emplId: input.emplId, observedMarker: "No matching values were found." };
      }
      const title = input.asOf === EFFECTIVE_DAY ? undefined : options.onJobSummary?.();
      const read = await driver.readJobSummary(input);
      if (title === undefined || read.state !== "read") return read;
      return { ...read, summary: { ...read.summary, jobRows: read.summary.jobRows.map(row => ({ ...row, jobTitle: { state: "present" as const, value: title } })) } };
    },
    searchPersonOrg: (input: typeof searches[number]) => {
      searches.push(input);
      const outcome = options.searchOutcome;
      if (outcome === undefined) return driver.searchPersonOrg(input);
      return searchPersonOrgWithPagePort(() => undefined, {
        search: async () => outcome,
        drill: async () => assert.fail("a nonmatching row must never be opened"),
        returnToResults: async () => assert.fail("a nonmatching row must never be opened"),
      }, input);
    } };
}
