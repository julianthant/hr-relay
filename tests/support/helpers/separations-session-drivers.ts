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
  return { kuali, ucpath,
    kualiDriver: () => createDeterministicKualiDriver(kuali, clock),
    ucpathDriver() {
      const person = createDeterministicUcpathPersonOrgDriver(FINALIZATION_NAME_SEARCH_OUTPUT, FINALIZATION_JOB_SUMMARY_READ);
      const filing = createDeterministicUcpathSmartHrWorldDriver(ucpath, () => clock.now());
      return { ...person,
        async readJobSummary(input: Parameters<typeof person.readJobSummary>[0]) {
          const read = await person.readJobSummary(input);
          if (input.asOf === "2026-06-20" && read.state === "read") {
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
