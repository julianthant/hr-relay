import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import assert from "node:assert/strict";
import { StatementSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createRunQueueProjectionTestWorld } from "../../../support/helpers/backend/run-queue-projection-world.js";
import { recordQueueFacts } from "../../../support/helpers/backend/queue-facts.js";
import { FICTIONAL_PERSON, seedPersonLookupPresentation } from "../../../support/fixtures/person-lookup-presentation.js";
import { PersonLookupInput } from "../../../../src/models/workflows/person-lookup/input.js";

const { world, cleanup } = createRunQueueProjectionTestWorld();
afterEach(cleanup);

const EID = { key: "detail-eid", value: FICTIONAL_PERSON.eid };
const DEPARTMENT = { key: "department", value: FICTIONAL_PERSON.department };
const NOTHING_STORED = { state: "absent", reason: "no finished step of this run has recorded a key fact" };
const lookupWorld = () => world({ descriptors: { resolve: () => personLookupDescriptor } });

it.each([
  ["Active", "Active"],
  ["Inactive", "Inactive"],
  ["On Leave", "On leave"],
])("orders the stored facts and words the HR status %s without opening evidence", async (stored, shown) => {
  const w = await lookupWorld();
  const { row, run } = seedPersonLookupPresentation(w);
  recordQueueFacts(w, run.envelope.runId, [DEPARTMENT, { key: "hr-status", value: stored }, EID]);
  const list = vi.spyOn(w.authority.runStateFacts, "list");
  const checkpoints = vi.spyOn(w.authority, "latestCheckpoint");
  assert.deepEqual(row()?.facts, { state: "present", value: [
    { label: "EID", value: FICTIONAL_PERSON.eid },
    { label: "HR status", value: shown, groupable: true },
    { label: "Department", value: FICTIONAL_PERSON.department, groupable: true },
  ] });
  expect(list).toHaveBeenCalledTimes(1);
  expect(checkpoints).not.toHaveBeenCalled();
});

it("reads the same queries for 28 rows whose finished step stored facts as for 28 whose step stored none", async () => {
  async function readsOf(withFacts: boolean) {
    const w = await lookupWorld();
    const rows = Array.from({ length: 28 }, (_row, index) => seedPersonLookupPresentation(w, { seed: 100 + index }));
    for (const { run } of rows) recordQueueFacts(w, run.envelope.runId, withFacts ? [EID, DEPARTMENT] : []);
    const all = vi.spyOn(StatementSync.prototype, "all");
    const get = vi.spyOn(StatementSync.prototype, "get");
    const list = vi.spyOn(w.authority.runStateFacts, "list");
    const receipts = vi.spyOn(w.authority, "getReceipt");
    const checkpoints = vi.spyOn(w.authority, "latestCheckpoint");
    const surfaces = w.projection.buildDashboardDayWire("2026-08-03").queueSurfaces;
    const counts = { queries: all.mock.calls.length + get.mock.calls.length, facts: list.mock.calls.length,
      receipts: receipts.mock.calls.length, checkpoints: checkpoints.mock.calls.length };
    vi.restoreAllMocks();
    assert.equal(surfaces.filter(({ facts }) => facts.state === "present").length, withFacts ? 28 : 0);
    return counts;
  }
  const bare = await readsOf(false);
  assert.ok(bare.queries > 0);
  assert.deepEqual(await readsOf(true), bare);
  assert.deepEqual([bare.facts, bare.receipts, bare.checkpoints], [28, 28, 0]);
});

it.each([
  ["active", "Active", "success"],
  ["inactive", "Inactive", "neutral"],
  ["found", "Found", "success"],
] as const)("shows the %s Outcome badge beside the stored EID", async (state, label, tone) => {
  const w = await lookupWorld();
  const input = state === "found" ? PersonLookupInput.parse({ mode: "match", lastName: "quillan", firstName: "petra", dob: "2/19/2030", crmCheck: true }) : undefined;
  const { row, run } = seedPersonLookupPresentation(w, { state, input });
  recordQueueFacts(w, run.envelope.runId, [EID]);
  assert.deepEqual(row()?.outcome, { label, tone });
  assert.deepEqual(row()?.facts, { state: "present", value: [{ label: "EID", value: FICTIONAL_PERSON.eid }] });
});

it("serves the row with its facts when a result field is empty", async () => {
  const w = await lookupWorld();
  const { row, run } = seedPersonLookupPresentation(w);
  recordQueueFacts(w, run.envelope.runId, [EID]);
  const reason = w.authority.receipts.get(run.envelope.runId)?.output.find(({ field }) => field === "reason");
  assert.ok(reason?.state === "satisfied" && reason.value.state === "allowed");
  assert.equal(reason.value.value, "");
  assert.deepEqual(row()?.facts, { state: "present", value: [{ label: "EID", value: FICTIONAL_PERSON.eid }] });
});

it("refuses a foreign receipt even when the row has stored facts", async () => {
  const w = await lookupWorld();
  const { row, run } = seedPersonLookupPresentation(w);
  recordQueueFacts(w, run.envelope.runId, [EID]);
  const receipt = w.authority.receipts.get(run.envelope.runId);
  assert.ok(receipt);
  receipt.configFingerprint = run.envelope.contractFingerprint;
  assert.throws(row, /receipt-identity-mismatch/u);
});

it("leaves out a status without words and a value no declaration names", async () => {
  const w = await lookupWorld();
  const { row, run } = seedPersonLookupPresentation(w);
  recordQueueFacts(w, run.envelope.runId, [EID, { key: "hr-status", value: "A" }, { key: "reason", value: "internal-code" }]);
  assert.deepEqual(row()?.facts, { state: "present", value: [{ label: "EID", value: FICTIONAL_PERSON.eid }] });
});

it("shows no fact for a run stored before facts were recorded, even when its receipt holds the values", async () => {
  const { row } = seedPersonLookupPresentation(await lookupWorld());
  assert.deepEqual(row()?.facts, NOTHING_STORED);
  assert.deepEqual(row()?.outcome, { label: "Active", tone: "success" });
});

it("uses the current attempt's latest facts", async () => {
  const w = await lookupWorld();
  const { row, run } = seedPersonLookupPresentation(w, { attempt: 2 });
  recordQueueFacts(w, run.envelope.runId, [EID, DEPARTMENT], 1);
  assert.deepEqual(row()?.facts, NOTHING_STORED);
  recordQueueFacts(w, run.envelope.runId, [EID], 2);
  assert.deepEqual(w.projection.queueSurface(run.envelope.runId)?.facts, { state: "present", value: [{ label: "EID", value: FICTIONAL_PERSON.eid }] });
});

it("withholds a protected test subject's stored employee ID", async () => {
  const w = await lookupWorld();
  const { row, run } = seedPersonLookupPresentation(w, { protectedInput: true });
  recordQueueFacts(w, run.envelope.runId, [EID]);
  assert.deepEqual(row()?.facts, { state: "absent", reason: "this run has no key fact the Queue may show" });
});

it("never shows the date of birth or SSN typed for a Match", async () => {
  const input = PersonLookupInput.parse({ mode: "match", lastName: "Quillan", firstName: "Petra A.", dob: "2/19/2030", ssn: "000112222" });
  const w = await lookupWorld();
  const { row, run } = seedPersonLookupPresentation(w, { input });
  recordQueueFacts(w, run.envelope.runId, [EID, DEPARTMENT]);
  const surface = row();
  assert.equal(surface?.facts.state, "present");
  assert.doesNotMatch(JSON.stringify(surface?.facts), /2\/19\/2030|000112222/u);
});

it("explains the facts of a workflow that is no longer registered", async () => {
  const w = await world({ descriptors: { resolve: () => undefined } });
  const { row, run } = seedPersonLookupPresentation(w);
  recordQueueFacts(w, run.envelope.runId, [EID]);
  assert.deepEqual(row()?.facts, { state: "absent", reason: "this workflow is no longer registered, so it declares no key facts" });
});
