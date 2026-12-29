import { createDeterministicI9Driver } from "../../../../../src/backend/systems/i9/driver/fake.js";
import { createDeterministicCrmOnboardingDriver } from "../../../../../src/backend/systems/crm/driver/fake.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../../src/backend/systems/ucpath/driver/fake.js";
import { deterministicHireOperations } from "../../../../../src/backend/systems/ucpath/driver/hire-fake.js";
import { CrmReadHireData } from "../../../../../src/models/systems/crm/read-hire-data.js";
import { UCPATH_HIRE_SUBJECT } from "../../../../../src/models/ui/ucpath-hire.js";
import { OnboardingInput } from "../../../../../src/models/workflows/onboarding/input.js";
import { deterministicPayPathOperations } from "../../../../../src/backend/systems/ucpath/driver/paypath-fake.js";
import { ReadOnboardingDatesOutputSchema } from "../../../../../src/models/systems/crm/read-onboarding-dates.js";
import { CrmDiscoveredRecordSchema } from "../../../../../src/models/systems/crm/search-onboarding-records.js";
import { UcpathPayPathReadSchema, type UcpathPayPathDriver } from "../../../../../src/models/ui/ucpath-paypath.js";
import { CrmDocDownloadCanonicalInput } from "../../../../../src/models/workflows/crm-doc-download/input.js";
import { PersonLookupInput } from "../../../../../src/models/workflows/person-lookup/input.js";
import { WorkStudyInput } from "../../../../../src/models/workflows/work-study/input.js";
import { EidSchema } from "../../../../../src/rules/identity/ids.js";
import { syntheticI9Store, syntheticOnboarding } from "../../../fixtures/onboarding-module.js";
import { catalogModule, childModule, type ScriptedWorkflow } from "./scripted-catalog.js";
import { EMERGENCY_CONTACT_SCRIPT, I9_CHECK_START_SCRIPT } from "./scripted-pdf-workflows.js";
import { SEPARATIONS_SCRIPT } from "./scripted-separations.js";

export type { ScriptedWorkflow, ScriptWorld, RecordedWrite } from "./scripted-catalog.js";
export { I9_PEOPLE } from "./scripted-pdf-workflows.js";
export { EMERGENCY_CONTACT_SCRIPT, I9_CHECK_START_SCRIPT, SEPARATIONS_SCRIPT };

type PayPathWorld = ReturnType<typeof deterministicPayPathOperations>;
const EFFECTIVE_DATE = "08/03/2026";

export const WORK_STUDY_SCRIPT: ScriptedWorkflow = {
  module: catalogModule("work-study"),
  writeNode: "save-transaction",
  submission: eid => ({ emplId: eid, effectiveDate: EFFECTIVE_DATE }),
  subjectOf: input => WorkStudyInput.parse(input).emplId,
  drivers(world) {

    const paypaths = new Map<string, PayPathWorld>();
    const paypathOf = (eid: string): PayPathWorld => {
      const known = paypaths.get(eid);
      if (known !== undefined) return known;
      const now = world.clock.now().toISOString();
      const created = deterministicPayPathOperations({ now, read: UcpathPayPathReadSchema.parse({
        pageStateId: "ucpath.paypath.position-data-ready", observedAt: now, emplId: eid, displayedName: "Lee, Jordan",
        position: { effectiveDate: "07/01/2026", positionChangeReason: "", positionPool: "", positionNumber: "40012345" },
      }) });
      paypaths.set(eid, created);
      return created;
    };
    const current = (): PayPathWorld => paypathOf(world.run().subject);

    const paypath: UcpathPayPathDriver & Pick<PayPathWorld, "readTransactionFindings" | "read"> = {
      readPayPathPosition: async (input) => { await world.hold(); return current().readPayPathPosition(input); },
      stagePayPathWorkStudy: async (target) => { await world.hold(); return current().stagePayPathWorkStudy(target); },
      readPayPathSubject: () => current().readPayPathSubject(),
      submitPayPathWorkStudy: async (input, capability) => {
        const run = world.run();
        world.record({ runId: run.runId, nodeId: run.heldNode(), eid: input.emplId });
        await current().submitPayPathWorkStudy(input, capability);
        if (run.loseAnswer()) throw new Error("the Save and Submit answer was not observed");
      },
      readTransactionFindings: (input) => current().readTransactionFindings(input),
      read: (id) => current().read(id),
    };
    return { ucpath: () => ({ ...createDeterministicUcpathPersonOrgDriver(), ...paypath }) };
  },
};

export const PERSON_LOOKUP_SCRIPT: ScriptedWorkflow = {
  module: catalogModule("person-lookup"),
  submission: eid => ({ emplId: eid, includeCrmDates: true }),
  subjectOf: input => {
    const parsed = PersonLookupInput.parse(input);
    if (!("emplId" in parsed)) throw new Error("the scripted Person Lookup run was not started by employee ID");
    return parsed.emplId;
  },
  drivers(world) {
    const ucpath = createDeterministicUcpathPersonOrgDriver();
    const crmFor = (eid: string) => {
      const record = CrmDiscoveredRecordSchema.parse({ recordId: "ONB-1", recordUrl: "https://act-crm.my.site.com/hr/ONB_ViewOnboarding?id=ONB-1",
        emplId: EidSchema.parse(eid), name: "Deterministic, Person", department: "Housing Dining Hospitality", firstDayOfService: "07/01/2026", dateSigned: "06/25/2026" });
      return createDeterministicCrmOnboardingDriver({ discovery: [record],
        record: { state: "found", record: { recordId: record.recordId, emplId: record.emplId, fullName: record.name, rawStage: "Completed" } },
        dates: ReadOnboardingDatesOutputSchema.parse({ emplId: record.emplId, state: "read", employmentDate: "2026-07-01", oathDate: "2026-06-25", reason: "" }) });
    };
    return {
      ucpath: () => ({ ...ucpath, searchPersonOrg: async (request: Parameters<typeof ucpath.searchPersonOrg>[0]) => { await world.hold(); return ucpath.searchPersonOrg(request); } }),
      crm: () => {
        const crm = crmFor(world.run().subject);
        return { ...crm,
          searchOnboardingRecords: async (request: Parameters<typeof crm.searchOnboardingRecords>[0]) => { await world.hold(); return crm.searchOnboardingRecords(request); },
          readOnboardingDates: async (request: Parameters<typeof crm.readOnboardingDates>[0]) => { await world.hold(); return crm.readOnboardingDates(request); } };
      },
    };
  },
};

export const crmDocEmail = (eid: string): string => `eid${eid}@example.test`;
const CRM_DOC_FILE_NAME = "Signed Offer Letter.pdf";

export const CRM_DOC_DOWNLOAD_SCRIPT: ScriptedWorkflow = {
  module: catalogModule("crm-doc-download"),
  submission: eid => ({ people: eid }),
  subjectOf: input => {
    const [person] = CrmDocDownloadCanonicalInput.parse(input).people;
    if (person?.kind !== "eid") throw new Error("the scripted CRM Document Download run was not started by employee ID");
    return person.value;
  },
  drivers(world) {
    const crmFor = (eid: string) => createDeterministicCrmOnboardingDriver({
      record: { state: "absent", queriedEid: EidSchema.parse(eid), reason: "unused by this workflow" }, dates: ReadOnboardingDatesOutputSchema.parse({ emplId: EidSchema.parse(eid), state: "no-confident-record", employmentDate: null, oathDate: null, reason: "" }),
      documents: [{ identity: { recordId: "ONB-1", eid: EidSchema.parse(eid), workEmail: crmDocEmail(eid), personalEmail: null }, totalDocuments: 1,
        documents: [{ index: 0, fileName: CRM_DOC_FILE_NAME, bytes: new TextEncoder().encode(`%PDF-1.7 synthetic ${eid}`) }] }] });
    return { crm: () => {
      const crm = crmFor(world.run().subject);
      return { ...crm,
        findDocumentRecord: async (subject: Parameters<typeof crm.findDocumentRecord>[0]) => { await world.hold(); return crm.findDocumentRecord(subject); },
        readIdocs: async (request: Parameters<typeof crm.readIdocs>[0]) => { await world.hold(); return crm.readIdocs(request); } };
    } };
  },
};

export const ONBOARDING_EMAIL = "hire@example.test";

export const ONBOARDING_SCRIPT: ScriptedWorkflow = {
  module: syntheticOnboarding,
  stores: () => [syntheticI9Store],
  children: [childModule("i9-lookup")],
  writeNode: "hire-create",
  submission: email => ({ email, mode: "new-hire", configuredJobEndDate: "06/30/2027" }),
  subjectOf: (input, workflowId) => workflowId === undefined || workflowId === "onboarding" ? OnboardingInput.parse(input).email : "",
  drivers(world) {
    const hires = new Map<string, ReturnType<typeof deterministicHireOperations>>();
    const i9s = new Map<string, ReturnType<typeof createDeterministicI9Driver>>();
    const keyed = <T>(known: Map<string, T>, make: () => T): T => {
      const subject = world.run().subject;
      const found = known.get(subject) ?? make();
      known.set(subject, found);
      return found;
    };
    const now = () => world.clock.now().toISOString();
    return {
      crm: () => ({ ...createDeterministicCrmOnboardingDriver({ discovery: [], record: { state: "absent", queriedEid: EidSchema.parse("10000001"), reason: "unused" },
        dates: ReadOnboardingDatesOutputSchema.parse({ emplId: EidSchema.parse("10000001"), state: "no-confident-record", employmentDate: null, oathDate: null, reason: "" }) }),
        readHireData: async () => { await world.hold(); return CrmReadHireData.example; } }),
      ucpath: () => {
        const base = createDeterministicUcpathPersonOrgDriver();
        const hire = keyed(hires, () => deterministicHireOperations({ now: now() }));
        return { ...base, ...hire, read: async (id: Parameters<typeof base.read>[0]) => id === UCPATH_HIRE_SUBJECT ? hire.readHireSubject() : base.read(id),
          searchPersonMatch: async () => { await world.hold(); return { hits: [], confirmed: [], dropped: [] }; },
          stageHire: async (...args: Parameters<typeof hire.stageHire>) => { await world.hold(); return hire.stageHire(...args); },
          submitHire: async (...args: Parameters<typeof hire.submitHire>) => {
            const run = world.run();
            world.record({ runId: run.runId, nodeId: run.heldNode(), eid: run.subject });
            await world.hold();
            const proof = await hire.submitHire(...args);
            if (run.loseAnswer()) throw new Error("the hire submit answer was not observed");
            return proof;
          } };
      },
      i9: () => {
        const i9 = keyed(i9s, () => createDeterministicI9Driver({ lookup: { i9Status: "not-found", signerName: "" }, now: now() }));
        return { ...i9, readSection2Signer: async (...args: Parameters<typeof i9.readSection2Signer>) => { await world.hold(); return i9.readSection2Signer(...args); },
          saveProfile: async (...args: Parameters<typeof i9.saveProfile>) => {
            const run = world.run();
            world.record({ runId: run.runId, nodeId: run.heldNode(), eid: run.subject });
            return i9.saveProfile(...args);
          },
          createRemote: async (capability: Parameters<typeof i9.createRemote>[0]) => {
            const run = world.run();
            const nodeId = run.heldNode();
            const start = i9.events.length;
            try {
              return await i9.createRemote(capability);
            } finally {
              for (const event of i9.events.slice(start)) {
                if (event === "commit:remote") world.record({ runId: run.runId, nodeId, eid: run.subject });
              }
            }
          } };
      },
    };
  },
};

export const SCRIPTED_WORKFLOWS: readonly ScriptedWorkflow[] = Object.freeze([WORK_STUDY_SCRIPT, PERSON_LOOKUP_SCRIPT, CRM_DOC_DOWNLOAD_SCRIPT, EMERGENCY_CONTACT_SCRIPT, I9_CHECK_START_SCRIPT, SEPARATIONS_SCRIPT, ONBOARDING_SCRIPT]);

export function scriptedWorkflow(workflowId: string): ScriptedWorkflow {
  const script = SCRIPTED_WORKFLOWS.find(candidate => candidate.module.descriptor.id === workflowId);
  if (script === undefined) throw new Error(`no scripted workflow ${workflowId}; scripted: ${SCRIPTED_WORKFLOWS.map(candidate => candidate.module.descriptor.id).join(", ")}`);
  return script;
}

export const scriptedDescriptorOf = (workflowId: string) => SCRIPTED_WORKFLOWS.flatMap(script => [script.module, ...(script.children ?? [])]).find(module => module.descriptor.id === workflowId)?.descriptor;
