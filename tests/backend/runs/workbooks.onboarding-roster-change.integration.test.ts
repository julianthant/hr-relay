import assert from "node:assert/strict";
import { afterAll, afterEach, it, vi } from "vitest";
import { buildRunWorkbookSection } from "../../../src/backend/runs/workbooks.js";
import { readTimelineRecords } from "../../../src/backend/storage/events/timeline-reader.js";
import { ERROR_CATALOG } from "../../../src/models/failures/error-catalog.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import type { EditableWorkbook } from "../../../src/models/dashboard/workbooks.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { onboardingWorkflow } from "../../../src/workflows/onboarding/workflow.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";

const CHANGED = { state: "unavailable", code: "WORKBOOK_ROSTER_CHANGED", candidates: [] };
const NO_CHOICE = { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] };
const OUTDATED = { state: "unavailable", code: "WORKBOOK_RUN_OUTDATED", candidates: [] };

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);
afterEach(() => vi.restoreAllMocks());

type Fixture = Awaited<ReturnType<typeof world.fixture>>;
const resolutionOf = (f: Fixture, run: RunRecord) => f.section(run).referenceChoices?.[0]?.resolution;

async function twoRosters() {
  const f = await world.fixture("unique", { second: "conflicting" });
  assert.ok(f.secondId);
  return { ...f, secondId: f.secondId };
}

function editSecond(f: Awaited<ReturnType<typeof twoRosters>>, legalName: string) {
  const record = f.library.read(f.secondId);
  const workbook = structuredClone(record.workbook);
  workbook.sheets[0].rows[1].cells[1].value = legalName;
  f.library.save(f.secondId, record.version, workbook);
}

const latestRequest = (f: Fixture) => ({ ...f.request, workbookReferences: f.request.workbookReferences.map(reference =>
  ({ ...reference, expectedVersion: f.library.read(reference.libraryId).version })) });

it.each([["chosen", 0], ["unselected", 1]] as const)("explains a changed %s roster without acting on the waiting hire or anyone else", async (_source, picked) => {
  const f = await twoRosters();
  const authority = f.database.authority;
  const run = f.park(f.start());
  const command = f.choice(run, picked);
  f.edit(workbook => { workbook.sheets[0].rows[1].cells[1].value = "Revised Hire"; });
  const request = latestRequest(f);
  const other = f.park(f.start({ ...request, submissions: [{ ...request.submissions[0], email: "other@example.test" }] }));
  const otherChoice = resolutionOf(f, other);
  const events = [run, other].map(({ envelope }) => readTimelineRecords(authority.timelineEvents, 0, envelope.runId));
  const saved = [f.library.read(f.id), f.library.read(f.secondId)];

  assert.deepEqual(resolutionOf(f, run), CHANGED);
  const refusal = f.kernel.execute(command);
  assert.deepEqual(refusal, { state: "rejected", commandId: command.commandId, code: "invalid-state",
    message: ERROR_CATALOG.WORKBOOK_VERSION_CONFLICT.text });
  const audit = authority.commandAudits.findByCommand(command.commandId);
  assert.deepEqual(audit?.result, refusal);
  assert.deepEqual(f.kernel.execute(command), refusal);
  assert.deepEqual(authority.commandAudits.findByCommand(command.commandId), audit);

  assert.deepEqual(resolutionOf(f, run), CHANGED);
  assert.deepEqual(resolutionOf(f, other), otherChoice);
  assert.notDeepEqual(otherChoice, CHANGED);
  assert.deepEqual([f.library.read(f.id), f.library.read(f.secondId)], saved);
  assert.deepEqual([run, other].map(({ envelope }) => readTimelineRecords(authority.timelineEvents, 0, envelope.runId)), events);
  for (const waiting of [run, other]) {
    const { runId } = waiting.envelope;
    assert.deepEqual(authority.runs.get(runId), waiting);
    assert.deepEqual(authority.gateResults.listByRun(runId), []);
    assert.deepEqual(f.repository.runOperations(runId), []);
    assert.deepEqual(authority.writeIntents.listByRun(runId), []);
  }
  assert.equal(authority.runs.listByWorkflow("onboarding").length, 2);
});

it("explains a changed roster from the one checked read of each captured roster", async () => {
  const f = await twoRosters();
  const run = f.park(f.start());
  const reads = () => {
    const read = vi.spyOn(f.repository, "read");
    const resolution = resolutionOf(f, run);
    const ids = read.mock.calls.map(([libraryId]) => libraryId);
    read.mockRestore();
    return { resolution, ids };
  };
  const current = reads();
  assert.equal(current.resolution?.state, "available");
  assert.deepEqual(current.ids, [f.id, f.secondId]);
  f.edit(workbook => { workbook.sheets[0].rows[1].cells[1].value = "Revised Hire"; });
  assert.deepEqual(reads(), { resolution: CHANGED, ids: [f.id, f.secondId] });
});

it.each([
  "missing worksheet", "renamed worksheet", "omitted bindings", "missing key", "duplicate key", "missing field", "duplicate field",
] as const)("keeps a changed roster unavailable with %s in the third source", async fault => {
  const f = await twoRosters();
  const { themes, hasFormulas, sheets } = structuredClone(f.library.read(f.secondId).workbook);
  const third = f.library.create({ name: "Third roster.xlsx", themes, hasFormulas, sheets });
  const request = { ...f.request, workbookReferences: [...f.request.workbookReferences,
    { entry: 1, libraryId: third.libraryId, sheetId: "people", expectedVersion: third.version }] };
  const run = f.park(f.start(request));
  const command = f.choice(run);
  f.edit(workbook => { workbook.sheets[0].rows[1].cells[1].value = "Revised Hire"; });
  const reads = () => {
    const read = vi.spyOn(f.repository, "read");
    const resolution = resolutionOf(f, run);
    const ids = read.mock.calls.map(([libraryId]) => libraryId);
    read.mockRestore();
    return { resolution, ids };
  };
  const ids = [f.id, f.secondId, third.libraryId];
  assert.deepEqual(reads(), { resolution: CHANGED, ids });
  const record = f.library.read(third.libraryId);
  const workbook = structuredClone(record.workbook);
  const sheet = workbook.sheets[0];
  if (fault === "missing worksheet") workbook.sheets.splice(0, 1);
  else if (fault === "renamed worksheet") sheet.name = "Renamed people";
  else if (fault === "omitted bindings") delete sheet.columnBindings;
  else {
    assert.ok(sheet.columnBindings);
    const index = fault.endsWith("key") ? 0 : 1;
    if (fault.startsWith("missing")) sheet.columnBindings[index] = { ...sheet.columnBindings[index], fieldId: null, basis: "unmapped" };
    else {
      sheet.columnBindings.push({ id: "extra-binding", sourceColumn: null, sourceHeader: "", fieldId: sheet.columnBindings[index].fieldId, basis: "unmapped" });
      sheet.width++;
      for (const row of sheet.rows) row.cells.push({ value: null });
    }
  }
  f.library.save(third.libraryId, record.version, workbook);
  assert.deepEqual(reads(), { resolution: NO_CHOICE, ids });
  assert.deepEqual(f.kernel.execute(command), { state: "rejected", commandId: command.commandId, code: "invalid-state",
    message: ERROR_CATALOG.WORKBOOK_VERSION_CONFLICT.text });
  assert.deepEqual(f.database.authority.runs.get(run.envelope.runId), run);
  assert.deepEqual(f.database.authority.gateResults.listByRun(run.envelope.runId), []);
  assert.deepEqual(f.repository.runOperations(run.envelope.runId), []);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(run.envelope.runId), []);
});

it("withholds changed guidance when every current roster loses its exact matching rows", async () => {
  const f = await twoRosters();
  const run = f.park(f.start());
  const removeMatch = (workbook: EditableWorkbook) => { workbook.sheets[0].rows[1].cells[0].value = f.key.toUpperCase(); };
  f.edit(removeMatch);
  assert.deepEqual(resolutionOf(f, run), CHANGED);
  const record = f.library.read(f.secondId);
  const workbook = structuredClone(record.workbook);
  removeMatch(workbook);
  f.library.save(f.secondId, record.version, workbook);
  const read = vi.spyOn(f.repository, "read");
  assert.deepEqual(resolutionOf(f, run), NO_CHOICE);
  assert.deepEqual(read.mock.calls.map(([libraryId]) => libraryId), [f.id, f.secondId]);
  read.mockRestore();
  f.edit(current => { current.sheets[0].rows[1].cells[0].value = f.key; });
  assert.deepEqual(resolutionOf(f, run), CHANGED);
  assert.deepEqual(f.database.authority.runs.get(run.envelope.runId), run);
  assert.deepEqual(f.database.authority.gateResults.listByRun(run.envelope.runId), []);
  assert.deepEqual(f.repository.runOperations(run.envelope.runId), []);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(run.envelope.runId), []);
});

type Fault = "missing" | "removed" | "older";

function breakSource(f: Fixture, fault: Fault, id: string) {
  if (fault === "removed") {
    const libraryState = f.repository.libraryState.bind(f.repository);
    vi.spyOn(f.repository, "libraryState").mockImplementation(libraryId =>
      libraryId === id ? { ...libraryState(libraryId), removed: true } : libraryState(libraryId));
    return;
  }
  const read = f.repository.read.bind(f.repository);
  vi.spyOn(f.repository, "read").mockImplementation(libraryId => {
    const record = read(libraryId);
    if (libraryId !== id || record === undefined) return record;
    return fault === "missing" ? undefined : { ...record, version: record.version - 1 };
  });
}

it.each([
  ["missing", 0], ["missing", 1], ["removed", 0], ["removed", 1], ["older", 0], ["older", 1],
] as const)("does not call a %s roster at place %i changed, even beside a changed one", async (fault, place) => {
  const f = await twoRosters();
  const run = f.park(f.start());
  const id = [f.id, f.secondId][place];
  breakSource(f, fault, id);
  assert.deepEqual(resolutionOf(f, run), NO_CHOICE);
  vi.restoreAllMocks();

  if (place === 0) editSecond(f, "Revised Second Hire");
  else f.edit(workbook => { workbook.sheets[0].rows[1].cells[1].value = "Revised Hire"; });
  assert.deepEqual(resolutionOf(f, run), CHANGED);
  breakSource(f, fault, id);
  assert.deepEqual(resolutionOf(f, run), NO_CHOICE);
  assert.deepEqual(f.database.authority.runs.get(run.envelope.runId), run);
});

it("reports corrupt saved content beside a changed roster instead of offering a new start", async () => {
  const f = await twoRosters();
  const run = f.park(f.start());
  f.edit(workbook => { workbook.sheets[0].rows[1].cells[1].value = "Revised Hire"; });
  const read = f.repository.read.bind(f.repository);
  vi.spyOn(f.repository, "read").mockImplementation(libraryId => {
    const record = read(libraryId);
    if (libraryId !== f.secondId || record === undefined) return record;
    const workbook = structuredClone(record.workbook);
    workbook.sheets[0].name = "Contradictory worksheet";
    return { ...record, workbook };
  });
  assert.throws(() => f.section(run), { name: "WorkbookLibraryError", code: "WORKBOOK_STORAGE_CORRUPT" });
});

it("offers no new start while two rosters would still show the same row label", async () => {
  const f = await twoRosters();
  f.edit(workbook => { workbook.name = "Other roster.xlsx"; });
  const run = f.park(f.start(latestRequest(f)));
  assert.deepEqual(resolutionOf(f, run), NO_CHOICE);
  f.edit(workbook => { workbook.sheets[0].rows[1].cells[1].value = "Revised Hire"; });
  assert.deepEqual(resolutionOf(f, run), NO_CHOICE);
  f.edit(workbook => { workbook.name = "First roster.xlsx"; });
  assert.deepEqual(resolutionOf(f, run), CHANGED);
  f.edit(workbook => { workbook.name = "Other roster.xlsx"; });
  assert.deepEqual(resolutionOf(f, run), NO_CHOICE);
  assert.deepEqual(f.database.authority.runs.get(run.envelope.runId), run);
  assert.deepEqual(f.database.authority.gateResults.listByRun(run.envelope.runId), []);
});

it("keeps a missing match, another workflow version and a hire that is not waiting apart from a changed roster", async () => {
  const f = await world.fixture("missing");
  const { descriptor } = compileWorkflow(onboardingWorkflow);
  const run = f.park(f.start());
  assert.deepEqual(resolutionOf(f, run), NO_CHOICE);
  f.edit(workbook => { workbook.sheets[0].rows[1].cells[0].value = f.key; });
  const shown = (contractFingerprint: typeof descriptor.contractFingerprint) =>
    buildRunWorkbookSection(f.database.authority, run, undefined, { ...descriptor, contractFingerprint }).referenceChoices?.[0]?.resolution;
  assert.deepEqual(shown(descriptor.contractFingerprint), CHANGED);
  assert.deepEqual(shown(FingerprintSchema.parse("f".repeat(64))), OUTDATED);

  const unparked = await twoRosters();
  const queued = unparked.start();
  unparked.edit(workbook => { workbook.sheets[0].rows[1].cells[1].value = "Revised Hire"; });
  assert.deepEqual(resolutionOf(unparked, queued), NO_CHOICE);
  assert.deepEqual(resolutionOf(unparked, unparked.park(queued)), CHANGED);
});
