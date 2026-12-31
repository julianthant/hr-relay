import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";
import { createOperatorProjection } from "../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/run-detail.js";
import { composeQueueSummaries } from "../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { readRunPanel, readRunSection } from "../../../src/backend/runs/queries/run-detail.js";
import { SectionUnavailableError } from "../../../src/backend/runs/commands/refusals.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, it } from "vitest";
import { authenticateOnboardingRosterChoice, buildRunWorkbookSection, createRunWorkbookService } from "../../../src/backend/runs/workbooks.js";
import { WorkbookReferenceWriteSchema } from "../../../src/models/processing/workbooks/read-result.js";
import { OnboardingCanonicalValueSchema, ONBOARDING_INPUT_EXAMPLE } from "../../../src/models/workflows/onboarding/input.js";
import { ONBOARDING_ROSTER_FIELDS, ONBOARDING_ROSTER_GATE_ID, OnboardingRosterChoiceSchema } from "../../../src/models/workflows/onboarding/roster.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { OnboardingReadHirePlan } from "../../../src/models/workflows/onboarding/read-hire-plan.js";
import { CrmReadHireData } from "../../../src/models/systems/crm/read-hire-data.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { onboardingWorkflow } from "../../../src/workflows/onboarding/workflow.js";
import { testRunService, testWorkerPorts } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../src/models/dashboard/projection.js";

const descriptor = compileWorkflow(onboardingWorkflow).descriptor;
const runWorld = createOnboardingRunWorld();
const { fixture } = runWorld;
afterAll(runWorld.close);
afterEach(runWorld.cleanup);

it("withholds pending choices and retained row values from both workbook section reads", async () => {
  const f = await fixture(), parked = f.park(f.start());
  const reader = testRunService(f.database, f.clock);
  let registered = true, current = descriptor;
  const descriptors = { resolve: (id: string) => registered && id === descriptor.id ? current : undefined };
  const projection = createOperatorProjection({ database: f.database, stateRoot: f.stateRoot, clock: f.clock,
    reader: { read: reader.read.bind(reader), list: reader.list.bind(reader), withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader),
      summaries: { ...composeQueueSummaries(f.database), activity: () => assert.fail("unexpected Activity read") } },
    appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), descriptors,
    ledger: createTransactionHistory(f.database.authority) });
  const native = createOperatorRunDetail({ database: f.database, stateRoot: f.stateRoot, projection, runReader: reader,
    canonical: { database: f.database, reader, descriptors } });
  const deps = { ...native, descriptors: { resolve: (id: string) => registered ? native.descriptors.resolve(id) : undefined } };
  const runId = parked.envelope.runId;
  const readPanel = () => readRunPanel(deps, runId, new AbortController().signal);
  const readSection = () => readRunSection(deps, runId, "workbook-writes");

  current = { ...descriptor, contractFingerprint: FingerprintSchema.parse("f".repeat(64)) };
  const outdated = await readSection();
  assert.ok(outdated.section === "workbook-writes");
  assert.deepEqual(outdated.payload.referenceChoices?.map(choice => choice.resolution),
    [{ state: "unavailable", code: "WORKBOOK_RUN_OUTDATED", candidates: [] }]);
  current = descriptor;

  for (const state of ["available", "resolved"] as const) {
    registered = true;
    const direct = await readSection();
    assert.ok(direct.section === "workbook-writes");
    assert.equal(direct.payload.referenceChoices?.[0]?.resolution.state, state);
    const panel = await readPanel();
    assert.ok(panel.state === "available");
    assert.deepEqual(panel.sections.find(section => section.section === "workbook-writes"), direct);
    assert.ok(JSON.stringify(direct).includes(f.key));

    registered = false;
    const retained = await readPanel();
    assert.ok(retained.state === "available");
    assert.equal(retained.detail.availableSections.includes("workbook-writes"), false);
    assert.equal(retained.sections.some(section => section.section === "workbook-writes"), false);
    assert.equal(retained.detail.header.title, UNAVAILABLE_WORKFLOW_LABEL);
    assert.doesNotMatch(JSON.stringify({ timeline: retained.detail.timeline, logs: retained.logs, sections: retained.sections }),
      /Fixture Hire|hire@example\.test|resolve-workbook-reference-row/u);
    await assert.rejects(readSection, SectionUnavailableError);
    registered = true;
    if (state === "available") assert.equal(f.kernel.execute(f.choice(parked)).state, "applied");
  }
});

describe("Onboarding captured roster admission and row choice", () => {
  it("fills only the authenticated gate-chosen row when the selected worksheet has duplicate emails", async () => {
    const f = await fixture("duplicate"), parked = f.park(f.start());
    const choice = f.choice(parked);
    assert.equal(choice.type, "resolve-workbook-reference-row");
    if (choice.type !== "resolve-workbook-reference-row") throw new Error("unexpected row command");
    assert.equal(choice.payload.sheetId, "people"); assert.equal(choice.payload.rowId, "people-person");
    assert.equal(f.kernel.execute(choice).state, "applied");
    const queued = f.database.authority.runs.get(parked.envelope.runId); assert.ok(queued?.lifecycle.state === "queued");
    const ports = testWorkerPorts(f.database, f.clock, { path: f.profilePath, descriptor, poolIndex: 1 });
    const worker = f.database.authority.workerSlots.list(descriptor.id).find(slot => slot.poolIndex === 1); assert.ok(worker);
    const claimed = ports.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId: worker.workerId });
    assert.equal(claimed.state, "applied"); if (claimed.state !== "applied") throw new Error("claim refused");
    const lifecycle = testRunService(f.database, f.clock), claim = { workerId: worker.workerId,
      claimGeneration: claimed.run.claimGeneration }, now = f.clock.now().toISOString();
    for (const state of ["validating", "running"] as const) {
      assert.equal(lifecycle.workerTransition({ commandId: randomUUID(), runId: queued.envelope.runId, claim,
        lifecycle: { state, workerId: worker.workerId, claimedAt: now, heartbeatAt: now } }).state, "applied");
    }
    const running = f.database.authority.runs.get(queued.envelope.runId); assert.ok(running?.lifecycle.state === "running");
    const gate = f.database.authority.gateResults.get(`${running.envelope.runId}:${ONBOARDING_ROSTER_GATE_ID}`); assert.ok(gate);
    const binding = authenticateOnboardingRosterChoice(f.database.authority, running, gate).row.binding;
    const command = WorkbookReferenceWriteSchema.parse({ kind: "patch-reference", writeId: "result", typeId: "onboarding-roster",
      referenceDigest: binding.referenceDigest, key: f.key, values: [{ fieldId: "eid", value: "10800000" }] });
    const workbooks = createRunWorkbookService({ database: f.database, clock: f.clock,
      resolveDescriptor: id => id === descriptor.id ? descriptor : undefined });
    assert.equal(workbooks.write(running, command).state, "applied");
    const rows = f.library.read(f.id).workbook.sheets[0].rows;
    assert.equal(rows[1].cells[3].value, "10800000"); assert.equal(rows[2].cells[3].value, null);
    assert.throws(() => workbooks.write(running, { ...command, referenceDigest: FingerprintSchema.parse("b".repeat(64)) }), { code: "WORKBOOK_INVALID" });
    const latest = f.database.authority.runs.get(running.envelope.runId); assert.ok(latest);
    assert.equal(lifecycle.requeue({ commandId: randomUUID(), runId: latest.envelope.runId,
      expectedVersion: latest.version, claim, cause: "recovery" }).state, "applied");
  });
  it("selects a General spreadsheet row from its captured key, fields and worksheet", async () => {
    const f = await fixture("duplicate", { general: true });
    assert.equal(f.library.metadata(f.id).typeId, "general");
    const parked = f.park(f.start());
    const choice = f.choice(parked);
    assert.equal(choice.type, "resolve-workbook-reference-row");
    if (choice.type !== "resolve-workbook-reference-row") throw new Error("unexpected row command");
    assert.equal(choice.payload.sheetId, "people"); assert.equal(choice.payload.rowId, "people-person");
    assert.equal(f.kernel.execute(choice).state, "applied");
    const queued = f.database.authority.runs.get(parked.envelope.runId); assert.ok(queued);
    assert.equal(queued.lifecycle.state, "queued");
    const gate = f.database.authority.gateResults.get(`${queued.envelope.runId}:${ONBOARDING_ROSTER_GATE_ID}`); assert.ok(gate);
    assert.equal(OnboardingRosterChoiceSchema.parse(gate.result.value).decision, "selected");
  });
  it("shows an unavailable row choice after the selected source changes and refuses the stale command", async () => {
    const f = await fixture("duplicate"), parked = f.park(f.start());
    const command = f.choice(parked);
    f.edit(workbook => { workbook.name = "Changed.xlsx"; });
    assert.deepEqual(f.section(parked).referenceChoices?.[0]?.resolution,
      { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] });
    assert.equal(f.kernel.execute(command).state, "rejected");
  });
  it("refuses an ambiguous Onboarding result before an authenticated roster gate choice", async () => {
    const f = await fixture("duplicate"), queued = f.start();
    const ports = testWorkerPorts(f.database, f.clock, { path: f.profilePath, descriptor, poolIndex: 1 });
    const worker = f.database.authority.workerSlots.list(descriptor.id).find(slot => slot.poolIndex === 1); assert.ok(worker);
    const claimed = ports.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId: worker.workerId });
    assert.equal(claimed.state, "applied"); if (claimed.state !== "applied") throw new Error("claim refused");
    const lifecycle = testRunService(f.database, f.clock), claim = { workerId: worker.workerId,
      claimGeneration: claimed.run.claimGeneration }, now = f.clock.now().toISOString();
    for (const state of ["validating", "running"] as const) {
      assert.equal(lifecycle.workerTransition({ commandId: randomUUID(), runId: queued.envelope.runId, claim,
        lifecycle: { state, workerId: worker.workerId, claimedAt: now, heartbeatAt: now } }).state, "applied");
    }
    const running = f.database.authority.runs.get(queued.envelope.runId); assert.ok(running?.lifecycle.state === "running");
    const roster = OnboardingCanonicalValueSchema.parse(running.input.parsed.value).roster;
    assert.equal(roster.state, "resolve-required"); if (roster.state !== "resolve-required") throw new Error("expected unresolved roster");
    const workbooks = createRunWorkbookService({ database: f.database, clock: f.clock,
      resolveDescriptor: id => id === descriptor.id ? descriptor : undefined });
    const command = WorkbookReferenceWriteSchema.parse({ kind: "patch-reference", writeId: "result", typeId: "onboarding-roster",
      referenceDigest: roster.binding.referenceDigest, key: f.key, values: [{ fieldId: "eid", value: "10800000" }] });
    assert.throws(() => workbooks.write(running, command), { code: "WORKBOOK_INVALID" });
    assert.deepEqual(f.repository.runOperations(running.envelope.runId), []);
    const latest = f.database.authority.runs.get(running.envelope.runId); assert.ok(latest);
    assert.equal(lifecycle.requeue({ commandId: randomUUID(), runId: latest.envelope.runId,
      expectedVersion: latest.version, claim, cause: "recovery" }).state, "applied");
  });
  it("refuses caller roster authority, wrong key/field/type declarations and malformed legal/lived cells", async () => {
    const f = await fixture("unique");
    for (const request of [
      { ...f.request, submissions: [{ ...f.request.submissions[0], roster: ONBOARDING_INPUT_EXAMPLE.roster }] },
      { ...f.request, workbookReferences: [] },
      { ...f.request, workbookReferences: [{ ...f.selection, expectedVersion: f.selection.expectedVersion + 1 }] },
    ]) assert.equal(f.plan(request).planned.length, 0);
    const wrongType = f.plan({ ...f.request, workbookReferences: [{ ...f.selection, typeId: "general" }] });
    assert.deepEqual(wrongType.planned, []);
    assert.deepEqual(wrongType.refused.map(({ entry, code }) => [entry, code]), [[1, "capability-unavailable"]]);
    for (const reference of [{ ...f.selection, keys: ["other@example.test"] }, { ...f.selection, fields: ["email", "livedName"] }]) {
      assert.throws(() => f.plan({ ...f.request, workbookReferences: [reference] }));
    }
    for (const values of [["", null], [4, null], [null, "Lived Name"], ["   ", "Lived Name"]]) {
      f.edit(workbook => { workbook.sheets[0].rows[1].cells = [f.key, ...values, null, null].map(value => ({ value })); });
      assert.equal(f.plan({ ...f.request, workbookReferences: [{ ...f.selection, expectedVersion: f.library.read(f.id).version }] }).planned.length, 0);
    }
  });

  it("holds a missing row and requires a new Start after its source changes", async () => {
    const f = await fixture("missing"), run = f.park(f.start());
    assert.deepEqual(f.section(run).referenceChoices?.[0]?.resolution,
      { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] });
    f.edit(workbook => { workbook.sheets[0].rows[1].cells[0].value = f.key.toUpperCase(); });
    assert.equal(f.section(run).referenceChoices?.[0]?.resolution.state, "unavailable");
    f.edit(workbook => { workbook.sheets[0].rows[1].cells[0].value = f.key; });
    assert.equal(f.section(run).referenceChoices?.[0]?.resolution.state, "unavailable");
    assert.equal(f.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "parked-gate");
    assert.deepEqual(f.repository.runOperations(run.envelope.runId), []);
  });

  it("rebuilds the chosen row in the selected worksheet, resumes once and leaves the original start snapshot unchanged", async () => {
    const f = await fixture(), run = f.park(f.start()), original = canonicalJsonStringify(run.input);
    function expectRowCandidates() {
      const available = f.section(run).referenceChoices?.[0]?.resolution;
      assert.ok(available?.state === "available"); assert.deepEqual(available.candidates.map(row => row.sheetId), ["people", "people"]);
      const pick = available.decision?.options[0];
      assert.equal(available.decision?.type, "pick-row");
      assert.deepEqual([pick?.id, pick?.send, pick?.confirm], ["confirm", { via: "action", actionKey: available.action.key },
        available.action.kind === "command" ? available.action.confirm : undefined]);
      const table = pick?.input?.kind === "candidate" ? pick.input.table : undefined;
      assert.deepEqual(table?.rows.map(({ sheetId, rowId, rowNumber }) => [sheetId, rowId, rowNumber]),
        available.candidates.map(({ sheetId, rowId }, index) => [sheetId, rowId, index + 2]));
    }
    expectRowCandidates();
    const request = f.choice(run); assert.ok(request.type === "resolve-workbook-reference-row");
    const command = { ...request, payload: { sheetId: "people", rowId: "people-second" } };
    assert.equal(f.kernel.execute(command).state, "applied");
    assert.equal(f.kernel.execute(command).state, "already-applied");
    const current = f.database.authority.runs.get(run.envelope.runId); assert.ok(current);
    assert.equal(current.lifecycle.state, "queued"); assert.equal(current.version, run.version + 1);
    assert.equal(canonicalJsonStringify(current.input), original);
    const gate = f.database.authority.gateResults.get(`${run.envelope.runId}:${ONBOARDING_ROSTER_GATE_ID}`); assert.ok(gate);
    const { row: chosen } = authenticateOnboardingRosterChoice(f.database.authority, current, gate);
    assert.equal(chosen.references.legalName, "Second Hire"); assert.equal(chosen.references.livedName, null);
    assert.equal(chosen.binding.sheetId, "people"); assert.equal(chosen.binding.workbookVersion, command.target.workbookVersion);
    const hirePlan = descriptorRuntimeNodes(descriptor).find(node => node.id === "hire-plan"); assert.ok(hirePlan?.kind === "task");
    const bound = OnboardingReadHirePlan.input.parse(hirePlan.bind({ input: current.input.parsed.value,
      outputs: { "crm-source": CrmReadHireData.example, "roster-choice": { decision: "selected", row: chosen } } }));
    assert.deepEqual(bound.roster, chosen);
    f.edit(workbook => { workbook.sheets[1].rows[1].cells[1].value = "Later"; });
    assert.deepEqual(authenticateOnboardingRosterChoice(f.database.authority, current, gate).row, chosen);
    assert.equal(f.section(current).referenceChoices?.[0]?.resolution.state, "resolved");
    assert.equal(f.kernel.execute({ ...command, commandId: runWorld.nextCommandId() }).state, "rejected");
    assert.deepEqual(f.repository.runOperations(run.envelope.runId), []);
    assert.equal(f.snapshots(), 1);
  });

  it("refuses generic gate bypass and binds resolution to exact retained input and native membership", async () => {
    const f = await fixture(), run = f.park(f.start());
    const command = f.choice(run); assert.ok(command.type === "resolve-workbook-reference-row");
    const forged = { ...ONBOARDING_INPUT_EXAMPLE.roster.row, binding: { ...ONBOARDING_INPUT_EXAMPLE.roster.row.binding,
      workbookId: f.id, sheetId: "people", rowId: "people-person" } };
    assert.equal(f.kernel.execute({ ...command, family: "gate", type: "resolve-gate",
      target: { runId: run.envelope.runId, expectedVersion: run.version, gateId: ONBOARDING_ROSTER_GATE_ID },
      payload: { result: { schemaHash: deriveSchemaHash(OnboardingRosterChoiceSchema, "output"), value: { decision: "selected", row: forged } } } }).state, "rejected");
    for (const target of [
      { ...command.target, referenceDigest: "b".repeat(64) }, { ...command.target, libraryId: "foreign" },
      { ...command.target, key: "other@example.test" }, { ...command.target, typeId: "general" },
      { ...command.target, gateId: "other-gate" }, { ...command.target, runId: randomUUID() }, { ...command.target, expectedVersion: run.version + 1 },
    ]) assert.equal(f.kernel.execute({ ...command, commandId: runWorld.nextCommandId(), target }).state, "rejected");
    const tampered = structuredClone(run); tampered.input.parsed.value = { ...OnboardingCanonicalValueSchema.parse(run.input.parsed.value),
      roster: { ...OnboardingCanonicalValueSchema.parse(run.input.parsed.value).roster, reason: "row-missing" } };
    assert.throws(() => buildRunWorkbookSection(f.database.authority, tampered));
    assert.equal(f.database.authority.gateResults.listByRun(run.envelope.runId).length, 0);
    assert.equal(f.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "parked-gate");
  });

  it("refuses a stale revision even when only the library type changes", async () => {
    const f = await fixture(), run = f.park(f.start()), command = f.choice(run);
    f.repository.putType({ id: "other-roster", name: "Other roster", keyFieldId: "email",
      fields: [...ONBOARDING_ROSTER_FIELDS], defaultWorkbookId: null });
    const record = f.library.read(f.id); assert.ok(record);
    const receipt = f.library.operatorOperation(f.id, randomUUID(), { kind: "metadata", expectedVersion: record.version,
      metadata: { typeId: "other-roster", sharePoint: null } });
    assert.equal(receipt.state, "applied"); assert.equal(f.repository.metadata(f.id).typeId, "other-roster");
    const changed = f.library.read(f.id); assert.ok(changed);
    assert.ok(command.type === "resolve-workbook-reference-row");
    assert.equal(f.kernel.execute({ ...command, target: { ...command.target, workbookVersion: changed.version } }).state, "rejected");
    assert.equal(f.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "parked-gate");
  });
  it.each(["revision", "key", "sheet", "fields", "names"] as const)("refuses stale %s authority without resuming or writing", async change => {
    const f = await fixture(), run = f.park(f.start()), command = f.choice(run);
    f.edit(workbook => {
      if (change === "revision") workbook.name = "Changed.xlsx";
      if (change === "key") workbook.sheets[0].rows[1].cells[0].value = "other@example.test";
      if (change === "sheet") workbook.sheets[0].id = "replacement-sheet";
      if (change === "fields") {
        const binding = workbook.sheets[0].columnBindings?.find(value => value.fieldId === "fullName"); assert.ok(binding);
        binding.fieldId = null;
      }
      if (change === "names") workbook.sheets[0].rows[1].cells[1].value = null;
    });
    const changed = f.library.read(f.id); assert.ok(changed);
    if (change === "fields") assert.equal(changed.workbook.sheets[0].columnBindings?.some(value => value.fieldId === "fullName"), false);
    const candidate = change !== "revision" && command.type === "resolve-workbook-reference-row"
      ? { ...command, target: { ...command.target, workbookVersion: changed.version } } : command;
    assert.equal(f.kernel.execute(candidate).state, "rejected");
    assert.equal(f.database.authority.gateResults.listByRun(run.envelope.runId).length, 0);
    assert.equal(f.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "parked-gate");
    assert.deepEqual(f.repository.runOperations(run.envelope.runId), []);
  });
});
