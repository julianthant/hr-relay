import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { RunEvidenceReceiptSchema } from "../../../../src/models/trust/evidence.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import assert from "node:assert/strict";
import { afterAll, afterEach, describe, it } from "vitest";
import { createRunQueueProjectionTestWorld } from "../../../support/helpers/backend/run-queue-projection-world.js";
import { FICTIONAL_PERSON, seedPersonLookupPresentation } from "../../../support/fixtures/person-lookup-presentation.js";
import { PersonLookupInput } from "../../../../src/models/workflows/person-lookup/input.js";
import { deriveEvidenceEntryId } from "../../../../src/models/trust/evidence-identity.js";
import { DAY, runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { visibleQueueKeys } from "../../../../src/dashboard/surfaces/queue/queue-keyboard-model.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const { world, queuedEventOf, cleanup } = createRunQueueProjectionTestWorld(profileFixtures.create);
afterEach(cleanup);
describe("served Person Lookup identity presentation", () => {
  it.each([
    { name: "found employee ID", input: { emplId: FICTIONAL_PERSON.eid }, state: "active", title: "Quillan, Petra A. · EID 10000001" },
    { name: "found lower-case name", input: { name: "quillan, petra a." }, state: "active", title: "Quillan, Petra A. · EID 10000001" },
    { name: "not-found employee ID", input: { emplId: FICTIONAL_PERSON.eid }, state: "not-found", title: FICTIONAL_PERSON.eid },
    { name: "not-found upper-case name", input: { name: "QUILLAN, PETRA A." }, state: "not-found", title: "Quillan, Petra A." },
    { name: "not-found protected test subject", input: { emplId: FICTIONAL_PERSON.eid }, state: "not-found", title: "Protected test subject", protectedInput: true },
    { name: "found protected test subject", input: { emplId: FICTIONAL_PERSON.eid }, state: "active", title: "Protected test subject", protectedInput: true },
    { name: "Match hides identifiers", input: { mode: "match", lastName: "QUILLAN", firstName: "PETRA A.", dob: "2/19/2030", ssn: "000112222" }, state: "found", title: "Quillan, Petra A. · EID 10000001" },
  ] as const)("serves the expected title for $name", async options => {
    const { row } = seedPersonLookupPresentation(await world({ descriptors: { resolve: () => personLookupDescriptor } }), { ...options, input: PersonLookupInput.parse(options.input) });
    const surface = row(); assert.ok(surface);
    assert.equal(surface.title, options.title);
    if (surface.facts.state === "present") for (const fact of surface.facts.value) {
      if (["Name", "Matched Name"].includes(fact.label)) assert.equal(fact.value, "Quillan, Petra A.");
    }
    if (options.state === "not-found") assert.equal(surface.subtitle.state, "absent");
    else assert.deepEqual(surface.subtitle, { state: "present", value: FICTIONAL_PERSON.eid });
    if ("protectedInput" in options) assert.equal(JSON.stringify(surface.facts).includes(FICTIONAL_PERSON.eid), false);
    assert.doesNotMatch(JSON.stringify({ title: surface.title, subtitle: surface.subtitle, facts: surface.facts }), /000112222|2\/19\/2030/u);
  });
});


it("shows an allowed resolved EID subtitle for a protected test subject", async () => {
  const { row } = seedPersonLookupPresentation(await world({ descriptors: { resolve: () => personLookupDescriptor } }), { protectedInput: true });
  const surface = row(); assert.ok(surface);
  assert.deepEqual(surface.subtitle, { state: "present", value: FICTIONAL_PERSON.eid });
});

it.each([
  { protectedInput: false, title: "Quillan, Petra A. · EID 10000001" },
  { protectedInput: true, title: "Protected test subject" },
])("keeps the served detail header equal to the Queue title with protectedInput=$protectedInput", async ({ protectedInput, title }) => {
  const { buildRunDetail } = await import("../../../../src/backend/runs/queries/run-detail.js");
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const { row, run } = seedPersonLookupPresentation(w, { protectedInput });
  const detail = buildRunDetail({ runReader: w.runReader, timeline: w.timeline, stateRoot: w.stateRoot,
    projection: w.projection, authority: w.authority, descriptors: { resolve: () => personLookupDescriptor } }, run.envelope.runId);
  assert.equal(detail.header.title, title);
  assert.equal(detail.header.title, row()?.title);
});

it("serves a retained undeclared run with its name and only administrative actions", async () => {
  const { buildRunDetail } = await import("../../../../src/backend/runs/queries/run-detail.js");
  const descriptors = { resolve: (id: string) => id === personLookupDescriptor.id ? personLookupDescriptor : undefined };
  const w = await world({ descriptors });
  const current = seedPersonLookupPresentation(w).run;
  const retained = runRecordOf({ seed: 81, workflow: "retired-workflow", displayName: "Retained run name" });
  w.authority.put(retained);
  const day = w.projection.buildDashboardDayWire(DAY);
  const retainedRow = day.queueSurfaces.find(row => row.runId === retained.envelope.runId);
  assert.ok(retainedRow);
  assert.equal(retainedRow.workflowUnavailable, true);
  assert.deepEqual(retainedRow.displayName, { state: "present", value: "Retained run name" });
  assert.deepEqual(retainedRow.actions.map(action => action.key), ["cancel", "rename"]);
  assert.equal(retainedRow.pauseControl?.command, undefined);
  assert.equal(day.queueSurfaces.find(row => row.runId === current.envelope.runId)?.title, "Quillan, Petra A. · EID 10000001");
  assert.deepEqual(day.attemptHistory?.map(row => row.runId).toSorted(), [current.envelope.runId, retained.envelope.runId].toSorted());

  const detail = buildRunDetail({ runReader: w.runReader, timeline: w.timeline, stateRoot: w.stateRoot,
    projection: w.projection, authority: w.authority, descriptors }, retained.envelope.runId);
  assert.equal(detail.header.workflowUnavailable, true);
  assert.equal(detail.header.title, "Retained run name");
});

it("serves every retired workflow under one neutral ID while rows and gates stay keyed by run", async () => {
  const { buildRunDetail } = await import("../../../../src/backend/runs/queries/run-detail.js");
  const { readStoredRunTimeline } = await import("../../../../src/backend/runs/queries/stored-run-read.js");
  const descriptors = { resolve: (id: string) => id === personLookupDescriptor.id ? personLookupDescriptor : undefined };
  const w = await world({ descriptors });
  const current = seedPersonLookupPresentation(w).run;
  const firstRetired = runRecordOf({ seed: 81, workflow: "retired-workflow", displayName: "First retained" });
  const secondRetired = runRecordOf({ seed: 82, workflow: "other-retired-workflow", displayName: "Second retained" });
  const retired = [firstRetired, { ...secondRetired, envelope: { ...secondRetired.envelope, itemId: firstRetired.envelope.itemId } }];
  const sharedItem = [firstRetired.envelope.itemId, 1];
  assert.deepEqual(retired.map(run => [run.envelope.itemId, run.envelope.attempt]), [sharedItem, sharedItem], "both retired runs are attempt 1 of one item ID");
  for (const run of retired) w.authority.put(run);
  const day = w.projection.buildDashboardDayWire(DAY);
  const rows = retired.map(run => day.queueSurfaces.find(row => row.runId === run.envelope.runId));
  assert.deepEqual(rows.map(row => [row?.workflowId, row?.workflowUnavailable]), [["unavailable-workflow", true], ["unavailable-workflow", true]]);
  assert.equal(new Set(rows.map(row => row?.runId)).size, 2, "only run identity keeps the two retired runs apart");
  const retiredIds = retired.map(run => String(run.envelope.runId));
  assert.deepEqual(visibleQueueKeys(day.queueSurfaces).filter(key => retiredIds.includes(key)).toSorted(), retiredIds.toSorted());
  assert.equal(day.queueSurfaces.find(row => row.runId === current.envelope.runId)?.workflowId, personLookupDescriptor.id);
  assert.equal(day.workflowCounts.find(count => count.workflowId === "unavailable-workflow")?.count, 2);
  assert.deepEqual(day.attemptHistory?.map(row => row.runId).toSorted(), [current.envelope.runId, ...retired.map(run => run.envelope.runId)].toSorted());

  const [first] = retired;
  const deps = { runReader: w.runReader, timeline: w.timeline, stateRoot: w.stateRoot, projection: w.projection, authority: w.authority, descriptors };
  const details = retired.map(run => buildRunDetail(deps, run.envelope.runId));
  assert.deepEqual(details.map(detail => detail.header.workflowId), ["unavailable-workflow", "unavailable-workflow"]);
  assert.doesNotMatch(JSON.stringify([day, details]), /retired-workflow/u);

  const gate = { ts: w.clock.now().toISOString(), workflow: first.envelope.workflow, runId: first.envelope.runId, attempt: 1,
    traceId: first.envelope.traceId, spanPath: `${first.envelope.traceId}/secret-gate`, gate: "secret-gate" };
  w.writer.emit({ ...gate, t: "gate.opened" });
  w.writer.emit({ ...gate, t: "gate.resolved", resolutionKey: "secret-key", resultHash: "b".repeat(64) });
  const records = readStoredRunTimeline(deps, first);
  const events = records.flatMap(({ payload }) => payload.kind === "span" ? [payload.event] : []);
  assert.deepEqual(events.map(event => event.t), ["gate.opened", "gate.resolved"]);
  assert.deepEqual(events.map(event => event.spanPath), [first.envelope.traceId, first.envelope.traceId]);
  assert.deepEqual(records.map(record => [record.workflow, record.payload.kind === "span" && "gate" in record.payload.event && record.payload.event.gate]),
    [["unavailable-workflow", "unavailable-gate"], ["unavailable-workflow", "unavailable-gate"]]);
  assert.doesNotMatch(JSON.stringify(records), /secret-key|secret-gate|retired-workflow|b{64}/u);
});

it("does not use unverified or unrelated result names and EIDs", async () => {
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const { row, run } = seedPersonLookupPresentation(w);
  const receipt = w.authority.receipts.get(run.envelope.runId); assert.ok(receipt);
  receipt.verification = [];
  assert.equal(row()?.title, FICTIONAL_PERSON.eid);
  assert.equal(row()?.subtitle.state, "absent");
});

it("keeps a protected document binding outside the EID display permission", async () => {
  const { allowsSubjectIdentity, resolveResultTitle } = await import("../../../../src/backend/runs/projections/run-subject-title.js");
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const { run } = seedPersonLookupPresentation(w, { protectedInput: true });
  const protectedRun = { ...run, input: { ...run.input, parsed: { ...run.input.parsed, protectedBindings: [{ kind: "test-data-local" as const,
    inputPath: "documentNumber" as const, name: "separationsKualiFinalizationCanaryDocumentNumber" as const, sourceId: run.envelope.runId }] } } };
  assert.equal(allowsSubjectIdentity(protectedRun, personLookupDescriptor), false);
  assert.equal(resolveResultTitle(personLookupDescriptor, protectedRun, w.authority.receipts.get(run.envelope.runId)), undefined);
});

it("refuses every foreign receipt identity before projecting a resolved name", async () => {
  const { resolveResultTitle } = await import("../../../../src/backend/runs/projections/run-subject-title.js");
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const { run } = seedPersonLookupPresentation(w);
  const receipt = w.authority.receipts.get(run.envelope.runId); assert.ok(receipt);
  for (const replacement of [
    { runId: "00000000-0000-4000-8000-000000000099" }, { traceId: "pl-100000-0099" }, { attempt: 2 },
    { workflowId: "another-workflow" }, { descriptorFingerprint: "e".repeat(64) }, { configFingerprint: "f".repeat(64) },
  ]) assert.throws(() => resolveResultTitle(personLookupDescriptor, run, RunEvidenceReceiptSchema.parse({ ...receipt, ...replacement })), /result-title-receipt-identity-mismatch/u);
});

it("preserves an operation group title when its workflow declares a person result title", async () => {
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  queuedEventOf(w, { seed: 1, shape: "operation", title: "Onboarding packet — 3 people" });
  const surface = w.projection.buildDashboardDayWire("2026-08-03").queueSurfaces[0];
  assert.ok(surface);
  assert.equal(surface.surfaceKind, "operation");
  assert.equal(surface.title, "Onboarding packet — 3 people");
});

it("keeps a verified name without promoting an unverified EID into the title", async () => {
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const { row, run } = seedPersonLookupPresentation(w);
  const receipt = w.authority.receipts.get(run.envelope.runId); assert.ok(receipt);
  const eidFact = deriveEvidenceEntryId(receipt.receiptId, "output", "activeStatus.details.eid");
  receipt.output = receipt.output.filter(fact => fact.id !== eidFact);
  assert.equal(row()?.title, "Quillan, Petra A.");
  assert.equal(row()?.subtitle.state, "absent");
});

it("uses the same confirmed title for operation members and their parent preview", async () => {
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  queuedEventOf(w, { seed: 1, shape: "operation", title: "Lookup group" });
  const { row } = seedPersonLookupPresentation(w, { shape: "operation-member", parentSeed: 1 });
  assert.equal(row()?.title, "Quillan, Petra A. · EID 10000001");
  const parent = w.projection.buildDashboardDayWire("2026-08-03").queueSurfaces.find(surface => surface.surfaceKind === "operation");
  assert.ok(parent?.surfaceKind === "operation");
  assert.deepEqual(parent.memberPreview, { state: "present", value: "Quillan, Petra A. · EID 10000001" });
});
