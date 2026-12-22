import { createDeterministicContactPersistence } from "../../../../../src/backend/systems/ucpath/driver/contact-fake.js";
import { ocrForm } from "../../../../../src/models/ocr/form-registry.js";
import { ExtractPdfPages } from "../../../../../src/models/processing/extraction/extract-pdf-pages.js";
import type { ExtractPdfPagesOutputSchema } from "../../../../../src/models/processing/extraction/extract-pdf-pages.js";
import { SearchPersonOrgOutputSchema } from "../../../../../src/models/systems/ucpath/search-person-org.js";
import { UcpathContactPageSnapshotSchema } from "../../../../../src/models/ui/ucpath-emergency-contact.js";
import { EmergencyContactMemberInputSchema } from "../../../../../src/models/workflows/emergency-contact-member/input.js";
import { EmergencyContactInputSchema } from "../../../../../src/models/workflows/emergency-contact/input.js";
import { bindManualOcrPageReading } from "../../../../../src/models/workflows/ocr/page-accounting.js";
import { buildOcrSourceManifest, ocrPageInputs } from "../../../../../src/models/workflows/ocr/source-manifest.js";
import type { UcpathStoreDriver } from "../../../../../src/models/ui/ucpath-driver.js";
import { defineTask } from "../../../../../src/workflow-kit/task.js";
import { defineServiceStore } from "../../../../../src/workflow-kit/task-registry.js";
import { taskStoreRegistry } from "../../../../../src/backend/app/registries/task-registry.js";
import type { z } from "zod";
import { createDeterministicI9Driver } from "../../../../../src/backend/systems/i9/driver/fake.js";
import { healthyCrmDriver } from "../../phase1f-executor-harness.js";
import { READING_ID, submittedPage } from "../../../fixtures/ocr/source-pages.js";
import { i9Candidate, i9Search } from "../../../fixtures/i9-check.js";
import { i9PageSubmission } from "../../../fixtures/i9-check-start.js";
import { I9CheckStartInput } from "../../../../../src/models/workflows/i9-check/start.js";
import { randomUUID } from "node:crypto";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../../src/backend/systems/ucpath/driver/fake.js";
import { EidSchema } from "../../../../../src/rules/identity/ids.js";
import { type UcpathPersonOrgDriver } from "../../../../../src/models/ui/ucpath-person-org.js";
import contactFixture from "../../../fixtures/ui/ucpath/emergency-contact.fixture.json" with { type: "json" };
import { catalogModule, childModule, type ScriptedWorkflow, type ScriptWorld } from "./scripted-catalog.js";

const EC_PEOPLE: Readonly<Record<string, string>> = { "10800000": "Example, Avery", "10800001": "Example, Blake" };
const PNG_PAGE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGvwAAAAASUVORK5CYII=", "base64");
const renderedPages = new WeakMap<ScriptWorld, Map<string, z.output<typeof ExtractPdfPagesOutputSchema>>>();
const pagesOf = (world: ScriptWorld): Map<string, z.output<typeof ExtractPdfPagesOutputSchema>> => {
  const known = renderedPages.get(world) ?? new Map<string, z.output<typeof ExtractPdfPagesOutputSchema>>();
  renderedPages.set(world, known);
  return known;
};

export const EMERGENCY_CONTACT_SCRIPT: ScriptedWorkflow = {
  module: catalogModule("emergency-contact"),
  children: ["ocr", "ocr-page", "person-lookup", "i9-lookup", "emergency-contact-member", "onbase"].map(childModule),
  writeNode: "contact-preview",
  submission: () => { throw new Error("an Emergency Contact run is started with its uploaded PDF: use the executor's submission()"); },
  subjectOf: (input, workflowId) => {
    if (workflowId !== "emergency-contact-member") return "";
    const eid = EmergencyContactMemberInputSchema.parse(input).record.assertedEid;
    if (eid === null) throw new Error("the scripted Emergency Contact member run holds no employee ID");
    return eid;
  },
  assertedEid: answers => Object.entries(EC_PEOPLE).find(([, name]) => name === answers["employee.name"])?.[0],
  contactAddress: { kind: "explicit", fields: { address1: null, address2: null, city: null, state: null, postalCode: null, country: "United States" } },
  async prepare(world, subject) {
    const people = subject.split(",").map(eid => ({ eid, name: EC_PEOPLE[eid] }));
    const named = people.flatMap(person => person.name === undefined ? [] : [person.name]);
    if (named.length !== people.length) throw new Error(`the scripted Emergency Contact PDF knows no people for ${subject}`);
    const document = await world.uploadPdf(new TextEncoder().encode(`%PDF-1.7\nSynthetic Emergency Contact ${subject}\n%%EOF`));
    const image = await world.putImage(PNG_PAGE);
    const rendered = { pageCount: people.length, pages: people.map((_, index) => ({ sourcePage: index + 1, image })) };
    pagesOf(world).set(document.sha256, rendered);
    const actorId = "local-operator";
    const pages = ocrPageInputs(buildOcrSourceManifest(document, rendered), READING_ID, "emergency-contact");
    const assertions = pages.map((page, index) => {
      const original = submittedPage(page, named[index], ocrForm("emergency-contact").pageKinds[0]);
      const reading = bindManualOcrPageReading(page, actorId, { ...original, source: { kind: "operator", actorId } });
      return { sourcePage: reading.input.sourcePage, extraction: reading.extraction };
    });
    return EmergencyContactInputSchema.parse({ document, readingId: READING_ID, roster: null, onbaseFiling: "skip",
      reading: { kind: "manual", actorId, assertions } });
  },
  stores(world) {
    const extraction = taskStoreRegistry.stores.find(store => store.namespace === "extraction");
    if (extraction === undefined) throw new Error("the task registry holds no extraction store");
    const render = defineTask(ExtractPdfPages, { sessions: [], async run({ ctx, input }) {
      const rendered = pagesOf(world).get(input.document.sha256);
      if (rendered === undefined) throw new Error("the scripted PDF has no rendered pages");
      ctx.recordData([{ direction: "read", field: "pageCount", value: rendered.pageCount }, { direction: "read", field: "pages", value: rendered.pages }]);
      return rendered;
    } });
    return [defineServiceStore("extraction", Object.fromEntries(Object.entries(extraction.tasks).map(([key, task]) => [key, task.contract.id === ExtractPdfPages.id ? render : task])))];
  },
  drivers(world) {
    const persistence = new Map<string, ReturnType<typeof createDeterministicContactPersistence>>();
    let ticks = world.clock.now().getTime();
    const now = () => new Date(++ticks).toISOString();
    return { crm: () => ({ ...healthyCrmDriver(), searchOnboardingRecords: async () => [] }),
      i9: () => createDeterministicI9Driver({ lookup: { i9Status: "not-found", signerName: "" }, now: world.clock.now().toISOString() }),
      ucpath: (): UcpathStoreDriver => {
      const base = createDeterministicUcpathPersonOrgDriver();
      let active: { eid: string; driver: ReturnType<typeof createDeterministicUcpathPersonOrgDriver> } | undefined;
      const forSubject = (input: { emplId: string; expectedName: string }) => {
        if (active?.eid === input.emplId) return active.driver;
        let backend = persistence.get(input.emplId);
        if (backend === undefined) {
          backend = createDeterministicContactPersistence(UcpathContactPageSnapshotSchema.parse({ ...contactFixture.page, displayedEid: input.emplId, displayedName: input.expectedName }), now);
          persistence.set(input.emplId, backend);
        }
        const session = backend.session();
        const driver = createDeterministicUcpathPersonOrgDriver(undefined, undefined, session.port, session.save);
        active = { eid: input.emplId, driver };
        return driver;
      };
      return { ...base,
        async searchPersonOrg(input) {
          await world.hold();
          if (input.kind !== "by-name") throw new Error("the scripted Emergency Contact run looks people up by name");
          const eid = Object.keys(EC_PEOPLE).find(candidate => EC_PEOPLE[candidate] === input.name);
          if (eid === undefined) throw new Error(`the scripted UCPath knows no ${input.name}`);
          const candidate = { emplId: eid, name: input.name, department: "Housing Dining Hospitality", jobTitle: "Fixture employee", employeeStatus: "active" as const, hdh: true,
            hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "" };
          return SearchPersonOrgOutputSchema.parse({ results: [candidate], selection: { status: "resolved", selected: candidate, candidateEids: [eid] } });
        },
        readEmergencyContacts: async input => { await world.hold(); return forSubject(input).readEmergencyContacts(input); },
        stageEmergencyContact: async (input, plan) => { await world.hold(); return forSubject(input).stageEmergencyContact(input, plan); },
        saveEmergencyContact: async (input, capability) => {
          const run = world.run();
          world.record({ runId: run.runId, nodeId: run.heldNode(), eid: input.emplId });
          const saved = await forSubject(input).saveEmergencyContact(input, capability);
          if (run.loseAnswer()) throw new Error("the Save answer was not observed");
          return saved;
        },
        read: id => active === undefined ? base.read(id) : active.driver.read(id),
      };
    } };
  },
};

export const I9_PEOPLE = Object.freeze([
  { eid: "10000001", name: "Example, Avery", firstName: "Avery" },
  { eid: "10000002", name: "Example, Blair", firstName: "Blair" },
] as const);

export const I9_CHECK_START_SCRIPT: ScriptedWorkflow = {
  module: catalogModule("i9-check-start"),
  children: ["ocr", "ocr-page", "person-lookup", "i9-lookup", "i9-check"].map(childModule),
  writeNode: "save-workbook",
  submission: () => { throw new Error("an I-9 Check Start run is started with its uploaded PDFs: use the executor's submission()"); },
  subjectOf: () => "",
  assertedEid: answers => I9_PEOPLE.find(person => person.firstName === answers["firstName"])?.eid,
  async prepare(world, subject) {
    const people = subject.split(",").map(eid => I9_PEOPLE.find(person => person.eid === eid));
    const documents = [];
    const actorId = "local-operator";
    for (const [index, person] of people.entries()) {
      if (person === undefined) throw new Error(`the scripted I-9 Check Start PDFs know no person for ${subject}`);
      const document = await world.uploadPdf(new TextEncoder().encode(`%PDF-1.7\nSynthetic I-9 ${person.eid}\n%%EOF`));
      const image = await world.putImage(PNG_PAGE);
      const rendered = { pageCount: 2, pages: [{ sourcePage: 1, image }, { sourcePage: 2, image }] };
      pagesOf(world).set(document.sha256, rendered);
      const readingId = randomUUID();
      const facts = [{ eid: person.eid, firstName: person.firstName, kind: "i9-section1" as const, dob: "01/15/2000" },
        { eid: person.eid, firstName: person.firstName, kind: "i9-section2" as const, hireDate: "06/01/2020" }];
      const assertions = ocrPageInputs(buildOcrSourceManifest(document, rendered), readingId, "i9").map((page, pageIndex) => {
        const fact = facts[pageIndex];
        if (fact === undefined) throw new Error("the scripted I-9 PDF has two pages");
        const reading = bindManualOcrPageReading(page, actorId, { ...i9PageSubmission(page, fact), source: { kind: "operator", actorId } });
        return { sourcePage: reading.input.sourcePage, extraction: reading.extraction };
      });
      documents.push({ document, fileName: `source-${String(index)}.pdf`, readingId, reading: { kind: "manual" as const, actorId, assertions } });
    }
    return I9CheckStartInput.parse({ documents, asOf: "2026-11-01", reviewerName: "Example Reviewer" });
  },
  stores: world => EMERGENCY_CONTACT_SCRIPT.stores?.(world) ?? [],
  drivers(world) {
    const candidates = I9_PEOPLE.map(person => ({ ...i9Candidate, emplId: EidSchema.parse(person.eid), name: person.name, startDate: "06/01/2020" }));
    const now = () => world.clock.now().toISOString();
    return { crm: () => healthyCrmDriver(), i9: () => createDeterministicI9Driver({ lookup: { i9Status: "not-found", signerName: "" }, now: now() }),
      ucpath: (): UcpathPersonOrgDriver => ({ ...createDeterministicUcpathPersonOrgDriver(),
        async searchPersonOrg(input) {
          await world.hold();
          return i9Search(candidates.filter(candidate => input.kind === "by-name" ? candidate.name === input.name : candidate.emplId === input.emplId));
        },
        async searchPersonMatch(input) {
          await world.hold();
          const confirmed = candidates.filter(candidate => candidate.name === `${input.lastName}, ${input.firstName}`).map(candidate => ({ emplId: candidate.emplId, name: candidate.name }));
          return { hits: confirmed, confirmed, dropped: [] };
        } }) };
  },
};
