import assert from "node:assert/strict";
import { afterAll, afterEach, it } from "vitest";
import { ONBOARDING_ROSTER_GATE_ID, OnboardingRosterChoiceSchema } from "../../../src/models/workflows/onboarding/roster.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);

it("names checked Onboarding sources distinctly while preserving exact choice, stale refusal and read-only review", async () => {
  const f = await world.fixture("unique", { second: "conflicting" });
  assert.ok(f.secondId);
  const run = f.park(f.start());
  const before = [f.library.read(f.id), f.library.read(f.secondId)];
  const resolution = f.section(run).referenceChoices?.[0]?.resolution;
  assert.ok(resolution?.state === "available");
  const labels = ['"Synthetic.xlsx" · people · Row 2', '"Other roster.xlsx" · people · Row 2'];
  assert.deepEqual(resolution.candidates.map(candidate => candidate.label), labels);
  assert.deepEqual(resolution.candidates.map(candidate => candidate.values?.find(value => value.fieldId === "fullName")?.value),
    ["Fixture Hire", "Other Hire"]);
  const input = resolution.decision?.options[0]?.input;
  assert.ok(input?.kind === "candidate");
  assert.deepEqual(input.table.rows.map(row => [row.name, row.cells[0]?.value]), labels.map(label => [label, label]));
  assert.equal(input.table.typed, undefined);
  assert.equal(new Set(input.table.rows.map(row => row.id)).size, 2);
  for (const candidate of resolution.candidates) {
    assert.ok(candidate.referenceDigest);
    assert.ok(!candidate.label.includes(candidate.referenceDigest));
    assert.ok(!candidate.label.includes(f.id) && !candidate.label.includes(f.secondId));
  }
  const command = f.choice(run, 1);
  assert.equal(f.kernel.execute(command).state, "applied");
  assert.equal(f.kernel.execute(command).state, "already-applied");
  const result = f.database.authority.gateResults.get(`${run.envelope.runId}:${ONBOARDING_ROSTER_GATE_ID}`);
  assert.ok(result);
  const selected = OnboardingRosterChoiceSchema.parse(result.result.value).row;
  assert.equal(selected.binding.workbookId, f.secondId);
  assert.equal(selected.binding.referenceDigest, resolution.candidates[1].referenceDigest);
  assert.equal(selected.binding.sheetId, "people");
  assert.equal(selected.binding.rowId, "people-person");
  assert.equal(selected.references.legalName, "Other Hire");
  assert.deepEqual([f.library.read(f.id), f.library.read(f.secondId)], before);
  assert.deepEqual(f.repository.runOperations(run.envelope.runId), []);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(run.envelope.runId), []);

  const stale = await world.fixture("unique", { second: "conflicting" });
  const parked = stale.park(stale.start());
  const oldChoice = stale.choice(parked, 0);
  stale.edit(workbook => { workbook.sheets[0].rows[1].cells[1].value = "Changed Hire"; });
  const changed = stale.library.read(stale.id);
  assert.equal(stale.section(parked).referenceChoices?.[0]?.resolution.state, "unavailable");
  const refused = stale.kernel.execute(oldChoice);
  assert.ok(refused.state === "rejected" && refused.code === "invalid-state");
  assert.deepEqual(stale.library.read(stale.id), changed);
  assert.equal(stale.database.authority.gateResults.get(`${parked.envelope.runId}:${ONBOARDING_ROSTER_GATE_ID}`), undefined);
  assert.deepEqual(stale.repository.runOperations(parked.envelope.runId), []);
  assert.deepEqual(stale.database.authority.writeIntents.listByRun(parked.envelope.runId), []);

  const single = await world.fixture();
  const ordinary = single.section(single.park(single.start())).referenceChoices?.[0]?.resolution;
  assert.ok(ordinary?.state === "available");
  assert.deepEqual(ordinary.candidates.map(candidate => candidate.label), ["people · Row 2", "people · Row 3"]);
});

it("holds indistinguishable saved Onboarding source names instead of inventing distinct labels", async () => {
  const f = await world.fixture("unique", { second: "conflicting" });
  assert.ok(f.secondId);
  const first = f.library.read(f.id);
  f.library.save(f.id, first.version, { ...first.workbook, name: "Other roster.xlsx" });
  const run = f.park(f.start({ ...f.request, workbookReferences: f.request.workbookReferences.map(reference =>
    ({ ...reference, expectedVersion: f.library.read(reference.libraryId).version })) }));
  const before = [f.library.read(f.id), f.library.read(f.secondId)];
  assert.deepEqual(f.section(run).referenceChoices?.[0]?.resolution,
    { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] });
  assert.deepEqual([f.library.read(f.id), f.library.read(f.secondId)], before);
  assert.equal(f.database.authority.gateResults.get(`${run.envelope.runId}:${ONBOARDING_ROSTER_GATE_ID}`), undefined);
  assert.deepEqual(f.repository.runOperations(run.envelope.runId), []);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(run.envelope.runId), []);
});
