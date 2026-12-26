import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { stepProofModuleOf } from "../../../../src/backend/app/registries/step-proof-modules.js";
import { workflowModuleOf, childWorkflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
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

export async function fixture(dryRun = false, proof = false, rosterSheets?: "conflicting") {
  const people = [
    { emplId: "10800000", name: rosterSheets === "conflicting" ? "Example, Jamie" : "Example, Avery" },
    { emplId: "10800001", name: "Example, Riley" },
  ];
  const filing = await onbaseFilingFixture();
  let clock: Parameters<typeof filing.session>[0] = () => { throw new Error("Fixture clock unavailable"); };
  const parent = proof ? stepProofModuleOf("onbase-import-members") : workflowModuleOf("onbase-import");
  assert.ok(parent);
  const member = childWorkflowModuleOf("onbase-import", "onbase");
  const f = await world.fixture({
    parent, member, release: true, record: true, pageCount: 2, dryRun, documentBytes: filing.bytes,
    fileName: "Avery-10800000.pdf", ...(rosterSheets === undefined ? {} : { rosterSheets }),
    employeeIds: people.map(person => person.emplId), lookupNames: people.map(person => person.name),
    sessions: sessionFactoryHarness({ onbase: filing.session(() => clock()), ucpath: () => lookupDriver(people), crm: healthyCrmDriver }),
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

export async function reopenReview(f: Awaited<ReturnType<typeof fixture>>) {
  const original = OnbaseImportInputSchema.parse(f.parentRun.input.raw);
  assert.ok(f.workbookReferences);
  const restart = f.canonical.start(f.root.descriptor, { ...original, roster: null, readingId: randomUUID() },
    { dryRun: false, workbookReferences: f.workbookReferences });
  const waiting = await f.canonical.execute(restart, new AbortController().signal);
  assert.equal(waiting.outcomes.at(-1)?.state, "parked-gate");
  const ocr = f.database.authority.runs.listChildren(restart.envelope.runId).find(child => child.envelope.workflow === "ocr");
  assert.ok(ocr);
  const review = f.database.authority.ocrReviews.latest(ocr.envelope.runId);
  assert.ok(review);
  assert.notEqual(review.seed.review.accounting.readingId, f.review.seed.review.accounting.readingId);
  assert.deepEqual(review.seed.review.accounting.manifest, f.review.seed.review.accounting.manifest);
  assert.deepEqual(review.records, f.review.records);
  return { restart, ocr, ...reviewCommands(f, ocr, f.readings) };
}
