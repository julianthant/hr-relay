import assert from "node:assert/strict";
import { afterAll, afterEach, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createOperatorProjection } from "../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/run-detail.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { readRunSection } from "../../../src/backend/runs/queries/run-detail.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { onboardingWorkflow } from "../../../src/workflows/onboarding/workflow.js";
import { testRunService } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../src/rules/validation/sha256.js";
import { ONBOARDING_ROSTER_GATE_ID, OnboardingRosterChoiceSchema } from "../../../src/models/workflows/onboarding/roster.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);

function servedSection(f: Awaited<ReturnType<typeof world.fixture>>, runId: string) {
  const descriptor = compileWorkflow(onboardingWorkflow).descriptor;
  const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
  const reader = testRunService(f.database, f.clock);
  const projection = createOperatorProjection({ database: f.database, stateRoot: f.stateRoot, clock: f.clock,
    reader, appVersion: "0.1.0", descriptorSetHash: descriptor.contractFingerprint, descriptors,
    ledger: createTransactionHistory(f.database.authority) });
  const deps = createOperatorRunDetail({ database: f.database, stateRoot: f.stateRoot, projection, runReader: reader,
    canonical: { database: f.database, reader, descriptors } });
  return readRunSection(deps, runId, "workbook-writes");
}

it("names checked Onboarding sources distinctly while preserving exact choice, stale refusal and read-only review", async () => {
  const f = await world.fixture("unique", { second: "conflicting" });
  assert.ok(f.secondId);
  const run = f.park(f.start());
  const before = [f.library.read(f.id), f.library.read(f.secondId)];
  const served = await servedSection(f, run.envelope.runId);
  assert.ok(served.section === "workbook-writes");
  const resolution = served.payload.referenceChoices?.[0]?.resolution;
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
  const singleRun = single.park(single.start());
  const singleSection = await servedSection(single, singleRun.envelope.runId);
  assert.ok(singleSection.section === "workbook-writes");
  const ordinary = singleSection.payload.referenceChoices?.[0]?.resolution;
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
  const served = await servedSection(f, run.envelope.runId);
  assert.ok(served.section === "workbook-writes");
  const choice = served.payload.referenceChoices?.[0];
  assert.ok(choice);
  assert.deepEqual(choice.resolution,
    { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] });
  const chosen = run.input.workbookReferences?.[1];
  assert.ok(chosen);
  const command = { commandId: world.nextCommandId(), requestedAt: f.clock.now().toISOString(),
    requestedBy: "local-operator", source: "run-detail", family: "run", type: "resolve-workbook-reference-row",
    target: { runId: run.envelope.runId, expectedVersion: run.version, gateId: ONBOARDING_ROSTER_GATE_ID,
      libraryId: choice.libraryId, typeId: choice.typeId, referenceDigest: choice.referenceDigest,
      key: choice.key, workbookVersion: f.library.read(f.id).version },
    payload: { referenceDigest: sha256Hex(canonicalJsonStringify(chosen)), workbookVersion: f.library.read(f.secondId).version,
      sheetId: "people", rowId: "people-person" } };
  const refused = f.kernel.execute(command);
  assert.ok(refused.state === "rejected" && refused.code === "invalid-state");
  const audit = f.database.authority.commandAudits.findByCommand(command.commandId);
  assert.ok(audit);
  assert.deepEqual(audit.request, command);
  assert.deepEqual(audit.result, refused);
  assert.deepEqual(f.kernel.execute(command), refused);
  assert.deepEqual(f.database.authority.commandAudits.findByCommand(command.commandId), audit);
  assert.deepEqual(f.database.authority.runs.get(run.envelope.runId), run);
  assert.deepEqual([f.library.read(f.id), f.library.read(f.secondId)], before);
  assert.equal(f.database.authority.gateResults.get(`${run.envelope.runId}:${ONBOARDING_ROSTER_GATE_ID}`), undefined);
  assert.deepEqual(f.repository.runOperations(run.envelope.runId), []);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(run.envelope.runId), []);
});

it.each(["workbook", "worksheet"] as const)("withholds a protected %s title from the real served Onboarding section", async place => {
  const f = await world.fixture("unique", { second: "conflicting", protectedSubmissionBindings: [
    { kind: "test-data-local", inputPath: "email", name: "onboardingCanaryRosterRow", sourceId: randomUUID() },
  ] });
  const title = `Protected ${f.key}`;
  f.edit(workbook => {
    if (place === "workbook") workbook.name = title;
    else workbook.sheets[0].name = title;
  });
  const run = f.park(f.start({ ...f.request, workbookReferences: f.request.workbookReferences.map(reference => ({
    ...reference, expectedVersion: f.library.read(reference.libraryId).version,
  })) }));
  const raw = f.section(run).referenceChoices?.[0]?.resolution;
  assert.ok(raw?.state === "available");
  assert.ok(raw.candidates.some(candidate => candidate.label.includes(title)));
  const before = f.database.authority.runs.get(run.envelope.runId);
  const served = await servedSection(f, run.envelope.runId);
  assert.ok(served.section === "workbook-writes");
  assert.deepEqual(served.payload.referenceChoices, []);
  assert.equal(JSON.stringify(served).includes(title), false);
  assert.equal(JSON.stringify(served).includes(f.key), false);
  assert.equal(JSON.stringify(served).includes("resolve-workbook-reference-row"), false);
  assert.deepEqual(f.database.authority.runs.get(run.envelope.runId), before);
  assert.deepEqual(f.database.authority.gateResults.listByRun(run.envelope.runId), []);
  assert.deepEqual(f.repository.runOperations(run.envelope.runId), []);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(run.envelope.runId), []);
});

it("serves a changed roster by its code alone and still withholds a protected hire's choice", async () => {
  const plain = await world.fixture("unique", { second: "conflicting" });
  const guarded = await world.fixture("unique", { second: "conflicting", protectedSubmissionBindings: [
    { kind: "test-data-local", inputPath: "email", name: "onboardingCanaryRosterRow", sourceId: randomUUID() },
  ] });
  const changed = { state: "unavailable", code: "WORKBOOK_ROSTER_CHANGED", candidates: [] };
  for (const f of [plain, guarded]) {
    const run = f.park(f.start());
    const title = `Protected ${f.key}`;
    f.edit(workbook => { workbook.name = title; });
    assert.deepEqual(f.section(run).referenceChoices?.[0]?.resolution, changed);
    const served = await servedSection(f, run.envelope.runId);
    assert.ok(served.section === "workbook-writes");
    assert.deepEqual(served.payload.referenceChoices?.map(choice => choice.resolution), f === plain ? [changed] : []);
    assert.equal(JSON.stringify(served).includes(title), false);
    assert.equal(JSON.stringify(served).includes("resolve-workbook-reference-row"), false);
    assert.deepEqual(f.database.authority.runs.get(run.envelope.runId), run);
  }
});
