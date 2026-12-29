import assert from "node:assert/strict";
import { afterAll, afterEach, it, vi } from "vitest";
import type { z } from "zod";
import type { RunCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { ONBOARDING_ROSTER_GATE_ID, OnboardingRosterChoiceSchema } from "../../../src/models/workflows/onboarding/roster.js";
import { readTimelineRecords } from "../../../src/backend/storage/events/timeline-reader.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";

type ReferenceChoiceInput = Extract<z.input<typeof RunCommandRequestSchema>, { type: "resolve-workbook-reference-row" }>;

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);
afterEach(() => vi.restoreAllMocks());

async function comparison(count: number) {
  const f = await world.fixture("unique", { second: "conflicting" });
  assert.ok(f.secondId);
  const ids = [f.id, f.secondId];
  if (count === 3) {
    const { libraryId: _libraryId, ...workbook } = f.library.read(f.secondId).workbook;
    const third = f.library.create({ ...workbook, name: "Third roster.xlsx" });
    ids.push(third.libraryId);
  }
  const request = { ...f.request, workbookReferences: ids.map(libraryId => ({
    ...f.selection, libraryId, expectedVersion: f.library.read(libraryId).version,
  })) };
  return { ...f, ids, request };
}

it.each([
  [2, 0, "edit"], [2, 0, "missing"], [2, 0, "removed"],
  [3, 0, "edit"], [3, 0, "missing"], [3, 0, "removed"],
  [3, 2, "edit"], [3, 2, "missing"], [3, 2, "removed"],
] as const)("refuses a displayed B choice after source %i/%i has an unselected %s", async (count, index, change) => {
  const f = await comparison(count);
  const run = f.park(f.start(f.request));
  const command = f.choice(run, 1);
  const id = f.ids[index];
  const record = f.library.read(id);
  if (change === "edit") {
    const workbook = structuredClone(record.workbook);
    workbook.sheets[0].rows[1].cells[1].value = "Changed Hire";
    f.library.save(id, record.version, workbook);
  } else if (change === "missing") {
    const read = f.repository.read.bind(f.repository);
    vi.spyOn(f.repository, "read").mockImplementation(libraryId => libraryId === id ? undefined : read(libraryId));
    assert.equal(f.repository.read(id), undefined);
    assert.ok(f.repository.creation(id));
  } else {
    const state = f.repository.libraryState.bind(f.repository);
    vi.spyOn(f.repository, "libraryState").mockImplementation(libraryId =>
      libraryId === id ? { ...state(libraryId), removed: true } : state(libraryId));
    assert.equal(f.repository.libraryState(id).removed, true);
    assert.deepEqual(f.repository.read(id), record);
  }
  const before = f.ids.map(libraryId => f.repository.read(libraryId));
  const events = readTimelineRecords(f.database.authority.timelineEvents, 0, run.envelope.runId);
  const result = f.kernel.execute(command);
  assert.ok(result.state === "rejected" && result.code === "invalid-state");
  assert.deepEqual(f.database.authority.runs.get(run.envelope.runId), run);
  assert.deepEqual(f.database.authority.gateResults.listByRun(run.envelope.runId), []);
  assert.deepEqual(readTimelineRecords(f.database.authority.timelineEvents, 0, run.envelope.runId), events);
  assert.deepEqual(f.ids.map(libraryId => f.repository.read(libraryId)), before);
  assert.deepEqual(f.repository.runOperations(run.envelope.runId), []);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(run.envelope.runId), []);
  assert.equal(f.section(run).referenceChoices?.[0]?.resolution.state, "unavailable");
});

it("binds the anchor version independently of B and preserves valid choice, replay and single-source behavior", async () => {
  const f = await comparison(3);
  assert.ok(f.secondId);
  const record = f.library.read(f.secondId);
  f.library.save(f.secondId, record.version, { ...record.workbook, name: "Revised B.xlsx" });
  const request = { ...f.request, workbookReferences: f.request.workbookReferences.map(reference => ({
    ...reference, expectedVersion: f.library.read(reference.libraryId).version,
  })) };
  const run = f.park(f.start(request));
  const command = f.choice(run, 1);
  assert.ok(command.type === "resolve-workbook-reference-row");
  assert.notEqual(command.target.workbookVersion, command.payload.workbookVersion);
  const events = readTimelineRecords(f.database.authority.timelineEvents, 0, run.envelope.runId);
  const invalid = { ...command, commandId: world.nextCommandId(), target: { ...command.target,
    workbookVersion: command.target.workbookVersion + 1 } };
  const refusal = f.kernel.execute(invalid);
  assert.ok(refusal.state === "rejected" && refusal.code === "invalid-state");
  assert.deepEqual(f.database.authority.runs.get(run.envelope.runId), run);
  assert.deepEqual(f.database.authority.gateResults.listByRun(run.envelope.runId), []);
  assert.deepEqual(readTimelineRecords(f.database.authority.timelineEvents, 0, run.envelope.runId), events);
  const malformed = { ...command, commandId: world.nextCommandId(), payload: { ...command.payload, workbookVersion: undefined } };
  assert.throws(() => f.kernel.execute(malformed), { message: "canonical-json-invalid" });
  assert.equal(f.database.authority.commands.get(malformed.commandId), undefined);
  assert.equal(f.database.authority.commandAudits.findByCommand(malformed.commandId), undefined);
  const { workbookVersion: _workbookVersion, ...missingVersion } = command.payload;
  for (const payload of [
    { ...command.payload, referenceDigest: "b".repeat(64) },
    { ...command.payload, workbookVersion: record.version },
    missingVersion,
    { ...command.payload, sheetId: "archive" },
    { ...command.payload, rowId: "missing-row" },
  ]) {
    const commandId = world.nextCommandId();
    const attempt: ReferenceChoiceInput = { ...command, commandId, payload };
    const result = f.kernel.execute(attempt);
    assert.ok(result.state === "rejected" && result.code === "invalid-state");
    assert.deepEqual(f.database.authority.commands.get(commandId), attempt);
    assert.deepEqual(f.database.authority.commandAudits.findByCommand(commandId)?.result, result);
  }
  assert.deepEqual(f.database.authority.runs.get(run.envelope.runId), run);
  assert.deepEqual(f.database.authority.gateResults.listByRun(run.envelope.runId), []);
  assert.deepEqual(readTimelineRecords(f.database.authority.timelineEvents, 0, run.envelope.runId), events);
  const before = f.ids.map(id => f.library.read(id));
  assert.equal(f.kernel.execute(command).state, "applied");
  const gate = f.database.authority.gateResults.get(`${run.envelope.runId}:${ONBOARDING_ROSTER_GATE_ID}`);
  assert.ok(gate);
  const row = OnboardingRosterChoiceSchema.parse(gate.result.value).row;
  assert.equal(row.binding.workbookId, f.secondId);
  assert.equal(row.binding.workbookVersion, command.payload.workbookVersion);
  assert.equal(row.binding.referenceDigest, command.payload.referenceDigest);
  assert.equal(row.references.legalName, "Other Hire");
  assert.deepEqual(f.ids.map(id => f.library.read(id)), before);
  f.edit(workbook => { workbook.sheets[0].rows[1].cells[1].value = "Later Hire"; });
  const settledEvents = readTimelineRecords(f.database.authority.timelineEvents, 0, run.envelope.runId);
  assert.equal(f.kernel.execute(command).state, "already-applied");
  assert.deepEqual(f.database.authority.gateResults.get(`${run.envelope.runId}:${ONBOARDING_ROSTER_GATE_ID}`), gate);
  assert.deepEqual(readTimelineRecords(f.database.authority.timelineEvents, 0, run.envelope.runId), settledEvents);
  assert.deepEqual(f.repository.runOperations(run.envelope.runId), []);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(run.envelope.runId), []);

  const single = await world.fixture();
  const parked = single.park(single.start());
  const choice = single.choice(parked);
  assert.ok(choice.type === "resolve-workbook-reference-row");
  assert.equal(choice.payload.referenceDigest, undefined);
  assert.equal(choice.payload.workbookVersion, undefined);
  assert.equal(single.kernel.execute(choice).state, "applied");
  assert.equal(single.kernel.execute(choice).state, "already-applied");
  assert.deepEqual(single.repository.runOperations(parked.envelope.runId), []);
  assert.deepEqual(single.database.authority.writeIntents.listByRun(parked.envelope.runId), []);
});
