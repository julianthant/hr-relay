import { createDeterministicUcpathPersonOrgDriver } from "../../../../../src/backend/systems/ucpath/driver/fake.js";
import { createDeterministicKualiDriver, createKualiFakeWorld, type KualiFakeWorld } from "../../../../../src/backend/systems/kuali/driver/fake.js";
import { createDeterministicUcpathSmartHrWorldDriver, createUcpathSmartHrFakeWorld, type UcpathSmartHrFakeWorld } from "../../../../../src/backend/systems/ucpath/driver/smart-hr-fake.js";
import { KUALI_SEPARATION_FORM_TYPE } from "../../../../../src/models/ui/kuali-separation-document.js";
import { UCPATH_PERSON_ORG_DETAIL_READY, UCPATH_PERSON_ORG_DETAIL_SCREEN, UCPATH_PERSON_ORG_DISPLAYED_EID, UCPATH_PERSON_ORG_SEARCH_READY, UCPATH_PERSON_ORG_SEARCH_SCREEN } from "../../../../../src/models/ui/ucpath-person-org.js";
import { SeparationsInput } from "../../../../../src/workflows/separations/workflow.js";
import { COMPOSITION_ACTION_ID, COMPOSITION_DOCUMENT_NAME, COMPOSITION_EID, COMPOSITION_RECEIPT, COMPOSITION_UCPATH_NAME } from "../../separations-composition-fixtures.js";
import { FINALIZATION_JOB_SUMMARY_READ, FINALIZATION_NAME_SEARCH_OUTPUT } from "../../kuali-finalization-fixtures.js";
import { createDeterministicNewKronosDriver } from "./new-kronos-fake.js";
import { catalogModule, type ScriptedWorkflow, type ScriptWorld } from "./scripted-catalog.js";

const SEPARATION_LAST_DAY = "06/12/2026";
type KualiDriver = ReturnType<typeof createDeterministicKualiDriver>;

interface SeparationWorld { readonly kuali: KualiFakeWorld; readonly ucpath: UcpathSmartHrFakeWorld }

function separationWorlds() {
  const worlds = new Map<string, SeparationWorld>();
  const worldOf = (documentNumber: string): SeparationWorld => {
    const known = worlds.get(documentNumber);
    if (known !== undefined) return known;
    const kuali = createKualiFakeWorld({ actionId: COMPOSITION_ACTION_ID, documentNumber, displayedEid: COMPOSITION_EID });
    kuali.separationForm = { formType: KUALI_SEPARATION_FORM_TYPE, employeeName: COMPOSITION_DOCUMENT_NAME, eid: COMPOSITION_EID, employeeType: "Student",
      studentTitleCode: "4921 - STDT 2", division: "Campus Dining and Retail", location: "Synthetic Hall", terminationType: "Move out of Area",
      lastDayWorked: SEPARATION_LAST_DAY, separationDate: SEPARATION_LAST_DAY, additionalComments: "", requestAcknowledged: false,
      timekeeperName: "", timekeeperComments: "", terminationEffectiveDate: "", department: "- - -", payrollTitleCode: "", payrollTitle: "",
      submittedTerminationTemplate: false, transactionNumber: "", finalPay: null };
    const created = { kuali, ucpath: createUcpathSmartHrFakeWorld({ emplId: COMPOSITION_EID, displayedName: COMPOSITION_UCPATH_NAME, nextTransactionId: COMPOSITION_RECEIPT }) };
    worlds.set(documentNumber, created);
    return created;
  };
  return worldOf;
}

export const SEPARATIONS_SCRIPT: ScriptedWorkflow = {
  module: catalogModule("separations"),
  submission: documentNumber => ({ documentNumber }),
  subjectOf: input => SeparationsInput.parse(input).documentNumber,
  drivers(world) {
    const worldOf = separationWorlds();

    const parked = new Set<string>();
    const hold = async (): Promise<void> => {
      const run = world.run();
      const step = `${run.runId}/${run.heldNode()}`;
      if (parked.has(step)) return;
      parked.add(step);
      await world.hold();
    };
    const recordWrite = (): void => { const run = world.run(); world.record({ runId: run.runId, nodeId: run.heldNode(), eid: COMPOSITION_EID }); };
    return {
      kuali: kualiDriver(world, worldOf, hold, recordWrite),
      ucpath: () => {
        const person = createDeterministicUcpathPersonOrgDriver(FINALIZATION_NAME_SEARCH_OUTPUT, FINALIZATION_JOB_SUMMARY_READ);
        const filings = new Map<string, ReturnType<typeof createDeterministicUcpathSmartHrWorldDriver>>();
        const filing = () => {
          const subject = world.run().subject;
          const known = filings.get(subject);
          if (known !== undefined) return known;
          const created = createDeterministicUcpathSmartHrWorldDriver(worldOf(subject).ucpath, () => world.clock.now());
          filings.set(subject, created);
          return created;
        };
        const personScreens: readonly unknown[] = [UCPATH_PERSON_ORG_SEARCH_SCREEN, UCPATH_PERSON_ORG_DETAIL_SCREEN];
        const personStates: readonly unknown[] = [UCPATH_PERSON_ORG_SEARCH_READY, UCPATH_PERSON_ORG_DETAIL_READY];
        return { ...person,
          searchPersonOrg: async (request: Parameters<typeof person.searchPersonOrg>[0]) => { await hold(); return person.searchPersonOrg(request); },
          readJobSummary: async (request: Parameters<typeof person.readJobSummary>[0]) => { await hold(); return person.readJobSummary(request); },
          scanTerminationTransactions: async (request: Parameters<typeof person.scanTerminationTransactions>[0]) => { await hold(); return filing().scanTerminationTransactions(request); },
          stageTermination: (request: Parameters<typeof person.stageTermination>[0]) => filing().stageTermination(request),
          stagePendingTerminationSweep: (request: Parameters<typeof person.stagePendingTerminationSweep>[0]) => filing().stagePendingTerminationSweep(request),
          commit: async (id: Parameters<typeof person.commit>[0], capability: Parameters<typeof person.commit>[1]) => { recordWrite(); return filing().commit(id, capability); },
          goto: (next: never) => personScreens.includes(next) ? person.goto(next) : filing().goto(next),
          waitFor: (stateId: never) => personStates.includes(stateId) ? person.waitFor(stateId) : filing().waitFor(stateId),
          read: (id: never) => id === UCPATH_PERSON_ORG_DISPLAYED_EID ? person.read(id) : filing().read(id) };
      },
      "new-kronos": () => createDeterministicNewKronosDriver({ employeeId: COMPOSITION_EID, displayName: COMPOSITION_DOCUMENT_NAME,
        punchDates: [SEPARATION_LAST_DAY], now: () => world.clock.now(), hold }),
    };
  },
};

function kualiDriver(world: ScriptWorld, worldOf: ReturnType<typeof separationWorlds>, hold: () => Promise<void>, recordWrite: () => void) {
  return () => {
    const drivers = new Map<string, KualiDriver>();
    const driver = () => {
      const subject = world.run().subject;
      const known = drivers.get(subject);
      if (known !== undefined) return known;
      const created = createDeterministicKualiDriver(worldOf(subject).kuali, world.clock);
      drivers.set(subject, created);
      return created;
    };
    return { system: "kuali" as const, read: (id: Parameters<KualiDriver["read"]>[0]) => driver().read(id),
      readActionListForDocument: async (request: Parameters<KualiDriver["readActionListForDocument"]>[0]) => { await hold(); return driver().readActionListForDocument(request); },
      readSeparationDocument: async (request: Parameters<KualiDriver["readSeparationDocument"]>[0]) => { await hold(); return driver().readSeparationDocument(request); },
      stageSeparationFinalization: async (target: Parameters<KualiDriver["stageSeparationFinalization"]>[0]) => { await hold(); return driver().stageSeparationFinalization(target); },
      readSavedSeparationFinalization: async (target: Parameters<KualiDriver["readSavedSeparationFinalization"]>[0]) => { await hold(); return driver().readSavedSeparationFinalization(target); },
      commit: async (id: Parameters<KualiDriver["commit"]>[0], capability: Parameters<KualiDriver["commit"]>[1]) => { recordWrite(); return driver().commit(id, capability); } };
  };
}
