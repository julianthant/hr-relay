import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { stepProofModuleOf } from "../../../../src/backend/app/registries/step-proof-modules.js";
import { workflowModuleOf, childWorkflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
import { createDeterministicContactPersistence } from "../../../../src/backend/systems/ucpath/driver/contact-fake.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { UcpathContactPageSnapshotSchema } from "../../../../src/models/ui/ucpath-emergency-contact.js";
import { EmergencyContactInputSchema } from "../../../../src/models/workflows/emergency-contact/input.js";
import contactPage from "../../fixtures/ui/ucpath/emergency-contact.fixture.json";
import { OnbaseImportInputSchema } from "../../../../src/models/workflows/onbase-import/input.js";
import { reviewCommands } from "./ocr-review-input.js";
import { SearchPersonOrgOutputSchema } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { createOcrReviewWorld } from "./ocr-review-world.js";
import { healthyCrmDriver, healthyUcpathDriver, sessionFactoryHarness } from "../phase1f-executor-harness.js";
import { onbaseFilingFixture } from "./onbase-filing-fixture.js";

const world = createOcrReviewWorld();
export const cleanup = world.cleanup;

function lookupDriver(people: readonly { emplId: string; name: string }[]) {
  const refuseContact = () => { throw new Error("Standalone import reached a UCPath contact operation"); };
  return { ...healthyUcpathDriver(), readEmergencyContacts: refuseContact, stageEmergencyContact: refuseContact, saveEmergencyContact: refuseContact,
    async searchPersonOrg(input: Parameters<ReturnType<typeof healthyUcpathDriver>["searchPersonOrg"]>[0]) {
      const person = people.find(entry => input.kind === "by-name" ? entry.name === input.name : "emplId" in input && entry.emplId === input.emplId);
      assert.ok(person);
      const candidate = { ...person, department: "Housing Dining Hospitality", jobTitle: "Fixture employee", employeeStatus: "active", hdh: true,
        hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "" };
      return SearchPersonOrgOutputSchema.parse({ results: [candidate], selection: { status: "resolved", selected: candidate, candidateEids: [person.emplId] } });
    },
  };
}

function contactSessions(people: Parameters<typeof lookupDriver>[0]) {
  let ticks = Date.parse(contactPage.page.observedAt);
  const persistence = createDeterministicContactPersistence(UcpathContactPageSnapshotSchema.parse({
    ...contactPage.page, displayedEid: "10800000", displayedName: "Example, Avery",
  }), () => new Date(++ticks).toISOString());
  return () => {
    const session = persistence.session();
    const lookup = lookupDriver(people);
    return { ...createDeterministicUcpathPersonOrgDriver(undefined, undefined, session.port, session.save),
      searchPersonOrg: lookup.searchPersonOrg.bind(lookup) };
  };
}

export async function fixture(dryRun = false, proof = false, scenario?: "conflicting" | "emergency-contact" | "skip" | "omitted") {
  const emergency = scenario !== undefined && scenario !== "conflicting";
  const people = [
    { emplId: "10800000", name: scenario === "conflicting" ? "Example, Jamie" : "Example, Avery" },
    { emplId: "10800001", name: "Example, Riley" },
  ];
  const filing = await onbaseFilingFixture();
  let clock: Parameters<typeof filing.session>[0] = () => { throw new Error("Fixture clock unavailable"); };
  const parent = proof ? stepProofModuleOf("onbase-import-members") : workflowModuleOf(emergency ? "emergency-contact" : "onbase-import");
  assert.ok(parent);
  const member = emergency ? childWorkflowModuleOf("emergency-contact", "emergency-contact-member") : childWorkflowModuleOf("onbase-import", "onbase");
  const f = await world.fixture({
    ...(scenario === "omitted" ? { startSteps: { stepOmissions: [{ workflow: "emergency-contact-member", step: "onbase-filing", facts: {} }] } } : {}),
    parent, member, onbaseFiling: scenario === "skip" ? "skip" : "file", coordinator: emergency, operatorEvidence: emergency, release: true, record: true, pageCount: 2, dryRun, documentBytes: filing.bytes,
    fileName: "Avery-10800000.pdf", ...(scenario === "conflicting" ? { rosterSheets: scenario } : {}),
    employeeIds: people.map(person => person.emplId), lookupNames: people.map(person => person.name),
    sessions: sessionFactoryHarness({ onbase: filing.session(() => clock()), ucpath: emergency ? contactSessions(people) : () => lookupDriver(people), crm: healthyCrmDriver }),
    screenshotCapture: { capture: async context => { assert.equal(context.screenshot.state, "available"); } },
    onHarness: harness => { clock = () => harness.authority.clock; },
  });
  const { database, parentRun, run } = f;
  const children = () => database.authority.runs.listChildren(parentRun.envelope.runId);
  assert.deepEqual(children().map(child => child.envelope.workflow), ["ocr"]);
  assert.equal(filing.pages.length, 0);
  const review = database.authority.ocrReviews.latest(run.envelope.runId);
  assert.ok(review);
  assert.equal(review.records.length, 2);
  return { ...f, filing, children, review };
}

export async function reopenReview(f: Awaited<ReturnType<typeof fixture>>, uploadAgain = false) {
  const original = f.parentRun.envelope.workflow === "emergency-contact"
    ? EmergencyContactInputSchema.parse(f.parentRun.input.raw) : OnbaseImportInputSchema.parse(f.parentRun.input.raw);
  const root = workflowModuleOf("onbase-import");
  assert.ok(root);
  const document = uploadAgain ? (await f.sources.upload({ actorId: "local-operator", fileName: "again.pdf",
    mediaType: "application/pdf", bytes: f.filing.bytes })).artifact : original.document;
  assert.equal(document.sha256, original.document.sha256);
  assert.ok(f.workbookReferences);
  const input = uploadAgain ? { document, reading: original.reading } : original;
  const worker = f.parentRun.envelope.workflow === root.descriptor.id ? f.canonical : f.canonical.freshWorker();
  const restart = worker.start(root.descriptor, { ...input, roster: null, readingId: randomUUID() },
    { dryRun: false, workbookReferences: f.workbookReferences });
  const waiting = await worker.execute(restart, new AbortController().signal);
  assert.equal(waiting.outcomes.at(-1)?.state, "parked-gate");
  const ocr = f.database.authority.runs.listChildren(restart.envelope.runId).find(child => child.envelope.workflow === "ocr");
  assert.ok(ocr);
  const review = f.database.authority.ocrReviews.latest(ocr.envelope.runId);
  assert.ok(review);
  assert.notEqual(review.seed.review.accounting.readingId, f.review.seed.review.accounting.readingId);
  if (uploadAgain) {
    assert.equal(review.seed.review.accounting.manifest.document.sha256, original.document.sha256);
    assert.equal(review.records.length, 2);
  } else {
    assert.deepEqual(review.seed.review.accounting.manifest, f.review.seed.review.accounting.manifest);
    assert.deepEqual(review.records, f.review.records);
  }
  return { restart, ocr, ...reviewCommands({ ...f, root }, ocr, f.readings) };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

export function addedClaim(f: Fixture, review: Pick<Fixture, "command">, sourcePage: number) {
  const { kernel } = f.canonical;
  const { target, ...request } = review.command("discard-ocr-record", 1);
  const pages = [{ pageKind: "emergency-contact", sourcePage }];
  assert.equal(kernel.execute({ ...request, target, type: "add-ocr-record", payload: { pages } }).state, "applied");
  const revision = f.database.authority.ocrReviews.latest(target.runId);
  const added = revision?.records.at(-1);
  const employee = revision?.records[1];
  assert.ok(added?.provenance && employee?.assertedEid);
  const { recordId } = added;
  const payload = { recordId, fields: employee.fields, assertedEid: employee.assertedEid };
  assert.equal(kernel.execute({ ...review.command("correct-ocr-record", 2), payload }).state, "applied");
  assert.equal(kernel.execute({ ...review.command("restore-ocr-record", 3), payload: { recordId } }).state, "applied");
  return payload;
}

export async function replacement(f: Fixture) {
  const next = await reopenReview(f, true);
  const added = addedClaim(f, next, 1);
  assert.notEqual(added.assertedEid, f.review.records[0]?.assertedEid);
  assert.equal(f.canonical.kernel.execute(next.command("discard-ocr-record", 4)).state, "applied");
  return { next, recordId: added.recordId };
}
