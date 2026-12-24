import { deriveEvidenceEntryId, evidenceEntryRef } from "../../../../src/models/trust/evidence-identity.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import { createRunQueueProjectionTestWorld } from "../../../support/helpers/backend/run-queue-projection-world.js";
import { FICTIONAL_PERSON, seedPersonLookupPresentation } from "../../../support/fixtures/person-lookup-presentation.js";
import { derivePersonLookupOutcome, resolvePersonLookupIdentity } from "../../../../src/rules/matching/person-lookup.js";
import { EidSchema } from "../../../../src/rules/identity/ids.js";
import { PersonLookupInput } from "../../../../src/models/workflows/person-lookup/input.js";

const { world, cleanup } = createRunQueueProjectionTestWorld();
afterEach(cleanup);

function lookupFacts(status = "Active", eid: string = FICTIONAL_PERSON.eid) {
  return [{ label: "EID", value: eid }, { label: "HR status", value: status }, { label: "Department", value: FICTIONAL_PERSON.department }];
}

it("projects three facts with one receipt read and no checkpoint reads", async () => {
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const { row } = seedPersonLookupPresentation(w);
  const receipts = vi.spyOn(w.authority, "getReceipt");
  const checkpoints = vi.spyOn(w.authority, "latestCheckpoint");
  assert.deepEqual(row()?.facts, { state: "present", value: lookupFacts() });
  assert.equal(receipts.mock.calls.length, 1);
  assert.equal(checkpoints.mock.calls.length, 0);
});

it("keeps protected identifiers out of facts", async () => {
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const { row } = seedPersonLookupPresentation(w, { protectedInput: true });
  assert.doesNotMatch(JSON.stringify(row()?.facts), new RegExp(FICTIONAL_PERSON.eid, "u"));
});

describe("served Person Lookup declared Queue details", () => {
  it.each(["active", "inactive", "found"] as const)("shows ordered lookup facts and a separate Outcome badge for %s", async state => {
    const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
    const input = state === "found" ? PersonLookupInput.parse({ mode: "match", lastName: "quillan", firstName: "petra", dob: "2/19/2030", crmCheck: true }) : undefined;
    const { row } = seedPersonLookupPresentation(w, { state, input });
    const surface = row(); assert.ok(surface);
    assert.deepEqual(surface.outcome, { label: state === "active" ? "Active" : state === "inactive" ? "Inactive" : "Found", tone: state === "inactive" ? "neutral" : "success" });
    assert.equal(surface.facts.state, "present");
    if (surface.facts.state !== "present") return;
    assert.equal(surface.facts.value.find(fact => fact.label === "EID")?.value, FICTIONAL_PERSON.eid);
    assert.ok(surface.facts.value.every(fact => fact.value !== "null" && fact.value !== ""));
    assert.ok(surface.facts.value.every(fact => !["state", "Outcome", "candidateEids", "code", "datesEid", "hdh", "reason", "ucpathSelection"].includes(fact.label)));
    assert.deepEqual(surface.facts.value, lookupFacts(state === "inactive" ? "Inactive" : "Active"));
  });
});

it("projects the confirmed Match person's EID from the derived terminal result", async () => {
  const input = PersonLookupInput.parse({ mode: "match", lastName: "Quillan", firstName: "Petra", dob: "2/19/2030" });
  const hit = { emplId: EidSchema.parse("10000002"), name: FICTIONAL_PERSON.name };
  const match = { hits: [hit], confirmed: [hit], dropped: [] };
  const identity = resolvePersonLookupIdentity({ input, match });
  const outcome = derivePersonLookupOutcome({ input, identity, match });
  assert.equal(outcome.details.eid, "10000002");
  assert.equal(outcome.details.matchedEid, "10000002");
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const { row, run } = seedPersonLookupPresentation(w, { input });
  const receipt = w.authority.receipts.get(run.envelope.runId); assert.ok(receipt);
  const eid = receipt.output.find(fact => fact.id === deriveEvidenceEntryId(receipt.receiptId, "output", "activeStatus.details.eid"));
  assert.ok(eid?.state === "satisfied" && eid.value.state === "allowed");
  eid.value.value = outcome.details.eid;
  assert.deepEqual(row()?.facts, { state: "present", value: lookupFacts("Active", "10000002") });
  assert.deepEqual(row()?.outcome, { label: "Found", tone: "success" });
});

it("withholds details without terminal verification and never matches a raw leaf name", async () => {
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const { row, run } = seedPersonLookupPresentation(w);
  const receipt = w.authority.receipts.get(run.envelope.runId); assert.ok(receipt);
  const eid = receipt.output.find(fact => fact.id === deriveEvidenceEntryId(receipt.receiptId, "output", "activeStatus.details.eid")); assert.ok(eid);
  eid.id = deriveEvidenceEntryId(receipt.receiptId, "output", "unrelated.eid");
  assert.deepEqual(row()?.facts, { state: "present", value: lookupFacts().slice(1) });
  eid.id = deriveEvidenceEntryId(receipt.receiptId, "output", "activeStatus.details.eid");
  receipt.verification = [];
  assert.equal(row()?.facts.state, "absent");
});

it("requires each displayed output to belong to its exact verification evidence", async () => {
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const { row, run } = seedPersonLookupPresentation(w);
  const receipt = w.authority.receipts.get(run.envelope.runId); assert.ok(receipt);
  const eid = deriveEvidenceEntryId(receipt.receiptId, "output", "activeStatus.details.eid");
  receipt.verification[0].evidence = receipt.verification[0].evidence.filter(ref => ref !== evidenceEntryRef(eid));
  assert.deepEqual(row()?.facts, { state: "present", value: lookupFacts().slice(1) });
});

it("omits undeclared mode and termination fields even when their values are retained", async () => {
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const { row, run } = seedPersonLookupPresentation(w);
  const receipt = w.authority.receipts.get(run.envelope.runId); assert.ok(receipt);
  for (const field of ["endDate", "terminationReason", "foundInUcpath", "matchedEid", "matchedName"]) {
    const fact: (typeof receipt.output)[number] | undefined = receipt.output.find(entry => entry.id === deriveEvidenceEntryId(receipt.receiptId, "output", `activeStatus.details.${field}`));
    assert.ok(fact?.state === "satisfied" && fact.value.state === "allowed");
    fact.value.value = "not applicable";
  }
  const facts = row()?.facts; assert.ok(facts?.state === "present");
  assert.deepEqual(facts.value.map(fact => fact.label), ["EID", "HR status", "Department"]);
});

it("reads declared node details only from this receipt's verified observation IDs", async () => {
  const descriptor = { ...personLookupDescriptor, titleProjection: undefined, outcomeProjection: undefined, subtitleProjection: undefined,
    details: [{ queueOrder: 1, key: "name", label: "Name", source: { nodeId: "active-status", fieldPath: "details.name" }, display: "text" as const }] };
  const w = await world({ descriptors: { resolve: () => descriptor } });
  const { row, run } = seedPersonLookupPresentation(w);
  const receipt = w.authority.receipts.get(run.envelope.runId); assert.ok(receipt);
  const output = receipt.output.find(fact => fact.id === deriveEvidenceEntryId(receipt.receiptId, "output", "activeStatus.details.name"));
  assert.ok(output?.state === "satisfied");
  const observation = { ...output, id: deriveEvidenceEntryId(receipt.receiptId, "observation", "active-status.details.name") };
  receipt.output = [];
  receipt.observations.push(observation);
  receipt.verification.push({ id: deriveEvidenceEntryId(receipt.receiptId, "verification", "node.active-status"),
    obligation: "node.active-status", mandatory: true, verdict: "verified", evidence: [evidenceEntryRef(observation.id)] });
  assert.deepEqual(row()?.facts, { state: "present", value: [{ label: "Name", value: FICTIONAL_PERSON.name }] });
  receipt.observations = [];
  assert.equal(row()?.facts.state, "absent");
});

it("refuses foreign receipt identity independently of outcome and subtitle projections", async () => {
  const descriptor = { ...personLookupDescriptor, titleProjection: undefined, outcomeProjection: undefined, subtitleProjection: undefined,
    details: [{ queueOrder: 1, key: "name", label: "Name", source: { kind: "result" as const, fieldPath: "activeStatus.details.name" }, display: "text" as const }] };
  const w = await world({ descriptors: { resolve: () => descriptor } });
  const { row, run } = seedPersonLookupPresentation(w);
  const receipt = w.authority.receipts.get(run.envelope.runId); assert.ok(receipt);
  receipt.configFingerprint = run.envelope.contractFingerprint;
  assert.notEqual(receipt.configFingerprint, run.envelope.configFingerprint);
  assert.throws(row, /detail-receipt-identity-mismatch/u);
});

it("withholds DOB and SSN from Match details while keeping verified facts", async () => {
  const input = PersonLookupInput.parse({ mode: "match", lastName: "Quillan", firstName: "Petra A.", dob: "2/19/2030", ssn: "000112222" });
  const { row } = seedPersonLookupPresentation(await world({ descriptors: { resolve: () => personLookupDescriptor } }), { input });
  const surface = row(); assert.ok(surface);
  assert.doesNotMatch(JSON.stringify(surface.facts), /2\/19\/2030|000112222/u);
  assert.equal(surface.facts.state, "present");
  if (surface.facts.state === "present") assert.deepEqual(surface.facts.value, lookupFacts());
});

it.each([
  { empty: true, missing: false, reason: "this run's evidence receipt records no output fact" },
  { empty: true, missing: true, reason: "this run's evidence receipt records no output fact" },
  { empty: false, missing: false, reason: "this workflow declares no detail fields" },
  { empty: false, missing: true, reason: "this workflow's detail declaration is unavailable" },
])("explains absent details with empty output $empty and unavailable descriptor $missing", async ({ empty, missing, reason }) => {
  const descriptor = { ...personLookupDescriptor, titleProjection: undefined, outcomeProjection: undefined,
    subtitleProjection: undefined, details: [] };
  const w = await world({ descriptors: { resolve: () => missing ? undefined : descriptor } });
  const { row, run } = seedPersonLookupPresentation(w);
  const receipt = w.authority.receipts.get(run.envelope.runId); assert.ok(receipt);
  if (empty) receipt.output = [];
  assert.deepEqual(row()?.facts, { state: "absent", reason });
});
