import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, it } from "vitest";
import { UUID_4 } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { launchRefusal } from "../../../src/backend/runs/start/launch-modes.js";
import { readableWorkflowDescriptor } from "../../../src/backend/app/registries/workflow-descriptors.js";
import { createStartPlanService } from "../../../src/backend/runs/commands/start-plan-service.js";
import { createStartCommandResultQuery } from "../../../src/backend/runs/queries/start-command-result.js";
import { authenticateOnboardingRosterExecution } from "../../../src/backend/runs/workbooks.js";
import { createWorkbookLibraryService } from "../../../src/backend/workbooks/workbook-library-service.js";
import { RunWorkbookReferenceSchema } from "../../../src/models/dashboard/workbooks.js";
import { startCommandFingerprint } from "../../../src/models/dashboard/start-command-result.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { OnboardingCanonicalValueSchema } from "../../../src/models/workflows/onboarding/input.js";
import { ONBOARDING_ROSTER_FIELDS } from "../../../src/models/workflows/onboarding/roster.js";
import { StartCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { lifecycleCommandId } from "../../../src/rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID, PositiveIntSchema } from "../../../src/rules/identity/ids.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { bindWorkflowDelegationTargets, type AnyWorkflowDescriptor } from "../../../src/workflow-kit/workflow.js";
import { onboardingWorkflow } from "../../../src/workflows/onboarding/workflow.js";
import { createProfileFixtureSet } from "../../support/helpers/admission-fixture.js";
import { createCommandKernelTestWorld } from "../../support/helpers/backend/command-kernel-harness.js";
import { recordHistoricalRecover } from "../../support/helpers/backend/record-historical-recover.js";
import { unexpectedWorkbookSync } from "../../support/helpers/backend/workbook-sync.js";
import { appliedRunIds, singleAppliedRunId } from "../../support/fixtures/operator-command-fixtures.js";
import { sourceBoundHarness } from "../../support/fixtures/integration/source-bound-fixtures.js";
import { failedSourceReadDescriptor, sourceBoundReadStores } from "../../support/fixtures/source-bound-read-fixtures.js";

const descriptor = compileWorkflow(onboardingWorkflow).descriptor;
const profiles = createProfileFixtureSet();
const world = createCommandKernelTestWorld(profiles.create);
afterAll(() => profiles.close());
afterEach(async () => {
  while (world.openDatabases.length) world.openDatabases.pop()!.close();
  while (world.profiles.length) await world.profiles.pop()!.close();
  while (world.roots.length) rmSync(world.roots.pop()!, { recursive: true, force: true });
});
const first = "hire@example.test", second = "second@example.test";

async function fixture(workflow: AnyWorkflowDescriptor = descriptor) {
  const lookup = readableWorkflowDescriptor("i9-lookup");
  assert.ok(lookup);
  bindWorkflowDelegationTargets([workflow, lookup]);
  const h = await world.createHarness(undefined, { descriptors: [workflow, lookup] });
  const repository = h.database.authority.workbooks;
  const library = createWorkbookLibraryService({ repository, clock: h.clock, sync: unexpectedWorkbookSync });
  const sheet = (id: string, rows: readonly (readonly [string, string, string])[]) => ({
    id, name: id, width: ONBOARDING_ROSTER_FIELDS.length, hidden: [], headerRow: 1,
    columnBindings: ONBOARDING_ROSTER_FIELDS.map((fieldId, index) => ({ id: `${id}-${index}`, sourceColumn: index,
      sourceHeader: fieldId, fieldId, basis: "manual" })),
    rows: [{ id: `${id}-header`, cells: ONBOARDING_ROSTER_FIELDS.map(value => ({ value })) },
      ...rows.map(([rowId, email, name]) => ({ id: rowId, cells: [email, `${name} Hire`, null, null, null].map(value => ({ value })) }))],
  });
  const saved = library.create({ name: "Selected roster.xlsx", themes: [], hasFormulas: false,
    sheets: [sheet("people", [["first", first, "First"], ["second", second, "Second"], ["upper", first.toUpperCase(), "Upper"], ["duplicate", first, "Duplicate"]]),
      sheet("archive", [["archived", first, "Archived"]])] });
  repository.putType({ id: "onboarding-roster", name: "Onboarding roster", keyFieldId: "email", fields: [...ONBOARDING_ROSTER_FIELDS], defaultWorkbookId: null });
  assert.equal(library.operatorOperation(saved.libraryId, "declare", { kind: "metadata", expectedVersion: saved.version,
    metadata: { typeId: "onboarding-roster", sharePoint: null } }).state, "applied");
  const config = h.database.authority.runtimeConfig.get(); assert.ok(config);
  const planner = createStartPlanService({ authority: h.database, authorityRead: h.database, clock: h.clock, ids: h.plannerIds,
    descriptors: { resolve: id => id === workflow.id ? workflow : undefined }, planTtlMs: 600_000,
    workbooks: library, configFingerprint: config.configFingerprint, configSnapshotId: config.configSnapshotId, plannedBy: "local-operator" });
  const selection = (entry: number, sheetId = "people", rowId = "first") => ({ entry,
    libraryId: saved.libraryId, sheetId,
    expectedVersion: library.read(saved.libraryId).version, selectedRow: { sheetId, rowId } });
  const submission = (email = first) => ({ email, mode: "rehire", configuredJobEndDate: "06/30/2027" });
  const request = (emails: readonly string[] = [first]) => ({ workflowId: descriptor.id, dryRun: false,
    submissions: emails.map(email => submission(email)), workbookReferences: emails.map((_email, index) => selection(index + 1)) });
  const plan = (value: unknown = request()) => {
    const wire = planner.plan(value), record = h.database.authority.startPlans.get(wire.startPlanId); assert.ok(record);
    return { wire, record };
  };
  const start = (record: ReturnType<typeof plan>["record"]) => appliedRunIds(h.kernel.execute(world.startCommand(record))).map(id => {
    const run = h.database.authority.runs.get(id); assert.ok(run); return run;
  });
  return { ...h, library, repository, id: saved.libraryId, selection, submission, request, plan, start };
}

function readReceipt(database: Awaited<ReturnType<typeof fixture>>["database"], command: ReturnType<typeof StartCommandRequestSchema.parse>) {
  const lookup = { commandId: command.commandId, actorId: LOCAL_OPERATOR_ACTOR_ID,
    commandFingerprint: startCommandFingerprint(command), dryRun: false };
  return createStartCommandResultQuery(database)(lookup);
}

function assertSuccessorAuditRequired(database: Awaited<ReturnType<typeof fixture>>["database"],
  command: ReturnType<typeof StartCommandRequestSchema.parse>, successor: { commandId: string; runId: string }) {
  const { authority } = database;
  const audit = authority.commandAudits.findByCommand(successor.commandId);
  assert.ok(audit);
  const isSuccessor = ({ target }: typeof audit.versionChanges[number]) => target.family === "run" && target.runId === successor.runId;
  assert.deepEqual(audit.versionChanges.filter(isSuccessor), [
    { target: { family: "run", runId: successor.runId }, before: 0, after: 1 },
  ]);
  const missingRevision = audit.versionChanges.filter(change => !isSuccessor(change));
  const wrongAfter = PositiveIntSchema.parse(2);
  const wrongRevision = audit.versionChanges.map(change => isSuccessor(change)
    ? { target: change.target, before: change.before, after: wrongAfter } : change);
  const position = database.changes.capturedChangeKey();
  try {
    for (const replacement of [{ ...audit, versionChanges: missingRevision }, { ...audit, versionChanges: wrongRevision }, undefined]) {
      Object.defineProperty(database, "authority", { value: { ...authority,
        commandAudits: { ...authority.commandAudits, findByCommand: id =>
          id === successor.commandId ? replacement : authority.commandAudits.findByCommand(id) },
      } satisfies typeof authority });
      assert.deepEqual(readReceipt(database, command), { state: "unavailable" });
      assert.deepEqual(database.changes.capturedChangeKey(), position);
    }
  } finally {
    Object.defineProperty(database, "authority", { value: authority });
  }
}

describe("selected saved Onboarding row start authority", () => {
  it("reconciles a lost live Rehire reply while the generic live launch is held", async () => {
    const installed = readableWorkflowDescriptor("onboarding");
    assert.ok(installed);
    assert.ok(launchRefusal(installed, false));
    const f = await fixture(installed);
    const { record } = f.plan();
    const command = StartCommandRequestSchema.parse(world.startCommand(record));
    const result = f.kernel.execute(command);
    assert.ok(result.state === "applied");
    const read = createStartCommandResultQuery(f.database);
    const lookup = { commandId: command.commandId, actorId: LOCAL_OPERATOR_ACTOR_ID,
      commandFingerprint: startCommandFingerprint(command), dryRun: false };
    const position = f.database.changes.capturedChangeKey();
    assert.deepEqual(read(lookup), { state: "recorded", commandFingerprint: lookup.commandFingerprint,
      dryRun: false, result: { state: "applied", commandId: command.commandId, affectedTargets: result.affectedTargets } });
    assert.deepEqual(read({ ...lookup, dryRun: true }), { state: "unavailable" });
    assert.deepEqual(f.database.changes.capturedChangeKey(), position);
  });

  it("reconciles the original live Rehire after the operator retries a cancelled member", async () => {
    const installed = readableWorkflowDescriptor("onboarding");
    assert.ok(installed);
    const f = await fixture(installed);
    const command = StartCommandRequestSchema.parse(world.startCommand(f.plan().record));
    const result = f.kernel.execute(command);
    const id = singleAppliedRunId(result);
    const root = f.database.authority.runs.get(id);
    assert.ok(root?.sessionId);
    assert.equal(f.kernel.execute(world.runCommand("cancel", id, root.version)).state, "applied");
    const cancelled = f.database.authority.runs.get(id);
    assert.ok(cancelled?.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
    const retry = f.kernel.execute(world.runCommand("retry", id, cancelled.version));
    const [retryId] = appliedRunIds(retry).filter(runId => runId !== id);
    const successor = f.database.authority.runs.get(retryId);
    assert.ok(successor);
    assert.equal(successor.sessionId, root.sessionId);
    assert.equal(successor.envelope.retryOf, id);
    assert.equal(f.database.authority.lifecycleJournal.findRunOrigin(retryId)?.operation, "retry");
    const position = f.database.changes.capturedChangeKey();
    assert.deepEqual(readReceipt(f.database, command),
      { state: "recorded", commandFingerprint: startCommandFingerprint(command), dryRun: false, result });
    assert.deepEqual(f.database.changes.capturedChangeKey(), position);
    assertSuccessorAuditRequired(f.database, command, { commandId: retry.commandId, runId: retryId });
  });

  it("reconciles a Start after genuine supersession and requires the replacement Start's exact transition", async () => {
    const f = await fixture(compileWorkflow({ ...onboardingWorkflow, enqueue: "supersede-active" }).descriptor);
    const original = StartCommandRequestSchema.parse(world.startCommand(f.plan().record));
    const firstResult = f.kernel.execute(original);
    const originalId = singleAppliedRunId(firstResult);
    const replacement = StartCommandRequestSchema.parse(world.startCommand(f.plan().record));
    const result = f.kernel.execute(replacement);
    const affected = appliedRunIds(result);
    assert.equal(affected.length, 2);
    assert.ok(affected.includes(originalId));
    const authority = f.database.authority;
    const prior = authority.runs.get(originalId);
    assert.ok(prior?.lifecycle.state === "terminal" && prior.lifecycle.outcome === "superseded");
    const position = f.database.changes.capturedChangeKey();
    assert.deepEqual(readReceipt(f.database, original),
      { state: "recorded", commandFingerprint: startCommandFingerprint(original), dryRun: false, result: firstResult });
    assert.deepEqual(readReceipt(f.database, replacement),
      { state: "recorded", commandFingerprint: startCommandFingerprint(replacement), dryRun: false, result });
    const supersession = lifecycleCommandId("operator-supersede", { commandId: replacement.commandId, runId: originalId });
    assert.ok(authority.lifecycleJournal.findAuditByCommand(supersession));
    Object.defineProperty(f.database, "authority", { value: { ...authority,
      lifecycleJournal: { ...authority.lifecycleJournal,
        findAuditByCommand: id => id === supersession ? undefined : authority.lifecycleJournal.findAuditByCommand(id) },
    } satisfies typeof authority });
    try {
      assert.deepEqual(readReceipt(f.database, replacement), { state: "unavailable" });
      assert.deepEqual(f.database.changes.capturedChangeKey(), position);
    } finally {
      Object.defineProperty(f.database, "authority", { value: authority });
    }
  });

  it("blocks registered new-hire Start and Rerun before planning and admits explicit preview and live rehire", async () => {
    const installed = readableWorkflowDescriptor("onboarding");
    assert.ok(installed);
    const f = await fixture(installed);
    const hire = { ...f.submission(), mode: "new-hire" };
    const request = { ...f.request(), submissions: [hire] };
    const refusal = { message: "Relay cannot verify remote I-9 creation for this workflow." };
    assert.throws(() => f.plan(request), refusal);
    const missing = { runId: UUID_4, expectedVersion: 1, intent: "rerun", selectedStepKeys: [] };
    for (const submissions of [request.submissions, []]) {
      assert.throws(() => f.plan({ ...request, submissions, rerunSource: missing }),
        { code: "target-not-found", message: "Rerun source does not exist" });
    }
    assert.throws(() => f.plan({ ...request, submissions: [f.submission(), hire] }), refusal);
    const missingMode = { email: hire.email, configuredJobEndDate: hire.configuredJobEndDate };
    for (const submission of [missingMode, { ...hire, mode: "unknown" }]) {
      assert.throws(() => f.plan({ ...request, submissions: [submission] }), refusal);
    }
    assert.deepEqual(f.plannerIds.minted(), []);
    assert.deepEqual(f.database.authority.runs.listByWorkflow(installed.id), []);
    assert.equal(launchRefusal(installed, false), refusal.message);
    assert.equal(launchRefusal(installed, false, false, [f.submission()]), undefined);
    const preview = f.plan({ ...request, dryRun: true });
    assert.equal(preview.record.planned.length, 1);
    const source = f.start(preview.record)[0];
    assert.equal(source.envelope.dryRun, true);
    assert.throws(() => f.plan({ ...request, rerunSource: { ...missing,
      runId: source.envelope.runId, expectedVersion: source.version } }), refusal);
    const rehire = f.plan({ ...f.request([second]), workbookReferences: [f.selection(1, "people", "second")] });
    assert.equal(f.start(rehire.record)[0].envelope.dryRun, false);
  });

  it("denies live rehire when the declared skip names a different transaction", async () => {
    const skip = onboardingWorkflow.modeSkipsTransaction;
    assert.ok(skip);
    const changed = compileWorkflow({ ...onboardingWorkflow, modeSkipsTransaction: { ...skip, nodeId: "i9-profile-save" } }).descriptor;
    const f = await fixture(changed);
    assert.throws(() => f.plan(), { message: "Relay cannot verify remote I-9 creation for this workflow." });
    assert.deepEqual(f.plannerIds.minted(), []);
  });

  it("binds the current content revision and rejects a duplicate worksheet pick", async () => {
    const f = await fixture();
    const selection = f.selection(1);
    const { wire, record } = f.plan({ ...f.request(), workbookReferences: [selection] });
    assert.deepEqual(wire.refused, []);
    assert.equal(wire.planned[0]?.workbookReferences?.[0]?.version, selection.expectedVersion);
    const duplicate = f.plan({ ...f.request(), workbookReferences: [selection, f.selection(1)] });
    assert.deepEqual(duplicate.wire.refused.map(refusal => refusal.code), ["capability-unavailable"]);
    const run = f.start(record)[0];
    const reference = RunWorkbookReferenceSchema.parse(run.input.workbookReferences?.[0].value);
    assert.equal(reference.request.expectedVersion, selection.expectedVersion);
    assert.equal(reference.request.sheetId, selection.sheetId);
  });

  it("refuses selected rows without the declared workbook-row input capability", async () => {
    const f = await fixture(compileWorkflow({ ...onboardingWorkflow, surfaces: {} }).descriptor);
    const { record } = f.plan();
    assert.equal(record.planned.length, 0); assert.deepEqual(record.refused.map(row => row.code), ["capability-unavailable"]);
    assert.deepEqual(f.database.authority.runs.listByWorkflow(descriptor.id), []);
  });

  it.each([false, true])("queues two independent runs from one command with mixed acceptance %s", async mixed => {
    const f = await fixture();
    const request = f.request(mixed ? [first, "missing@example.test", second] : [first, second]);
    request.workbookReferences = mixed
      ? [f.selection(1), f.selection(2, "people", "missing"), f.selection(3, "people", "second")]
      : [f.selection(1), f.selection(2, "people", "second")];
    const { record, wire } = f.plan(request);
    assert.deepEqual(record.refused.map(row => row.entry), mixed ? [2] : []);
    assert.deepEqual(wire.planned.map(row => row.workbookReferences?.[0]?.selectedRow), [
      { sheetId: "people", rowId: "first" }, { sheetId: "people", rowId: "second" }]);
    const runs = f.start(record);
    assert.equal(runs.length, 2); assert.notEqual(runs[0].envelope.runId, runs[1].envelope.runId);
    assert.notEqual(runs[0].envelope.itemId, runs[1].envelope.itemId);
    assert.equal(runs[0].sessionId, runs[1].sessionId);
    for (const [index, run] of runs.entries()) {
      assert.equal(run.lifecycle.state, "queued");
      const input = OnboardingCanonicalValueSchema.parse(run.input.parsed.value);
      assert.equal(input.email, [first, second][index]); assert.equal(input.mode, "rehire");
      assert.equal(input.roster.state, "resolved");
      if (input.roster.state !== "resolved") throw new Error("selected row not resolved");
      assert.equal(input.roster.row.references.legalName, ["First Hire", "Second Hire"][index]);
      const reference = RunWorkbookReferenceSchema.parse(run.input.workbookReferences?.[0].value);
      assert.equal(reference.request.expectedVersion, f.selection(1).expectedVersion);
      assert.deepEqual(reference.request.keys, [input.email]);
      assert.deepEqual(reference.request.fields, ONBOARDING_ROSTER_FIELDS);
      assert.deepEqual(reference.request.selectedRow, wire.planned[index].workbookReferences?.[0]?.selectedRow);
    }
    assert.deepEqual(f.repository.lastUsed(descriptor.id)?.sources, [{ libraryId: f.id, sheetId: "people" }]);
    assert.deepEqual(f.database.authority.runs.listByWorkflow(descriptor.id).map(run => run.envelope.runId).sort(), runs.map(run => run.envelope.runId).sort());
    assert.deepEqual(f.writeCalls, []);
  });

  it("refuses a reviewed batch whose accepted entries use different physical worksheets", async () => {
    const f = await fixture();
    const request = f.request([first, second]);
    request.workbookReferences = [f.selection(1, "archive", "archived"), f.selection(2, "people", "second")];
    const { record } = f.plan(request);
    assert.equal(record.planned.length, 2);
    const command = world.startCommand(record);
    const result = f.kernel.execute(command);
    assert.equal(result.state, "rejected");
    if (result.state === "rejected") assert.equal(result.code, "replan-required");
    assert.equal(f.database.authority.startPlans.get(record.startPlanId)?.consumedBy, undefined);
    assert.deepEqual(f.database.authority.runs.listByWorkflow(descriptor.id), []);
    assert.equal(f.repository.lastUsed(descriptor.id), undefined);
  });

  it("retains ambiguous physical selection in the reference digest and plan fingerprint", async () => {
    const f = await fixture();
    const a = f.plan(), request = f.request(); request.workbookReferences = [f.selection(1, "people", "duplicate")];
    const b = f.plan(request);
    const aRef = RunWorkbookReferenceSchema.parse(a.record.planned[0].workbookReferences?.[0].value);
    const bRef = RunWorkbookReferenceSchema.parse(b.record.planned[0].workbookReferences?.[0].value);
    assert.deepEqual(aRef.snapshot, bRef.snapshot);
    assert.deepEqual(aRef.snapshot.worksheets.map(sheet => sheet.sheetId), ["people"]);
    assert.deepEqual(aRef.request.selectedRow, { sheetId: "people", rowId: "first" });
    assert.deepEqual(bRef.request.selectedRow, { sheetId: "people", rowId: "duplicate" });
    assert.equal(aRef.snapshot.rows[0].state, "ambiguous");
    assert.notEqual(a.record.inputFingerprint, b.record.inputFingerprint);
    const aInput = OnboardingCanonicalValueSchema.parse(a.record.planned[0].input.value);
    const bInput = OnboardingCanonicalValueSchema.parse(b.record.planned[0].input.value);
    assert.ok(aInput.roster.state === "resolved" && bInput.roster.state === "resolved");
    assert.notEqual(aInput.roster.row.binding.referenceDigest, bInput.roster.row.binding.referenceDigest);
    assert.equal(bInput.roster.row.references.legalName, "Duplicate Hire");
    const run = f.start(a.record)[0];
    const forged = RunRecordSchema.parse({ ...run, input: { ...run.input, parsed: { ...run.input.parsed,
      value: { ...aInput, roster: { ...aInput.roster, row: { ...aInput.roster.row,
        binding: { ...aInput.roster.row.binding, rowId: "duplicate" }, references: bInput.roster.row.references } } } } } });
    assert.throws(() => authenticateOnboardingRosterExecution(f.database.authority, forged), { code: "WORKBOOK_STORAGE_CORRUPT" });
  });

  it("refuses invalid membership, stale revisions and caller roster without queued effects", async () => {
    const f = await fixture();
    const cases = [
      { ...f.request(), workbookReferences: [f.selection(1, "foreign", "first")] },
      { ...f.request(), workbookReferences: [f.selection(1, "people", "missing")] },
      { ...f.request(), workbookReferences: [f.selection(1, "people", "people-header")] },
      { ...f.request(), workbookReferences: [{ ...f.selection(1), expectedVersion: f.selection(1).expectedVersion + 1 }] },
      { ...f.request(), submissions: [{ ...f.submission(), roster: {} }] },
      { ...f.request(), dryRun: true, submissions: [{ ...f.submission(), mode: "unknown" }] },
      { ...f.request(), submissions: [{ ...f.submission(), email: second }] },
    ];
    for (const request of cases) {
      const { record } = f.plan(request); assert.equal(record.planned.length, 0); assert.deepEqual(record.refused.map(row => row.entry), [1]);
    }
    const { record } = f.plan({ ...f.request(), workbookReferences: [{ ...f.selection(1), typeId: "general" }] });
    assert.deepEqual(record.planned, []);
    assert.deepEqual(record.refused.map(({ entry, code }) => [entry, code]), [[1, "capability-unavailable"]]);
    assert.deepEqual(f.database.authority.runs.listByWorkflow(descriptor.id), []);
    assert.deepEqual(f.writeCalls, []); assert.deepEqual(f.workerCalls, []);
  });

  it("refuses invalid typed names from the selected saved version", async () => {
    const f = await fixture(), current = f.library.read(f.id), workbook = structuredClone(current.workbook);
    workbook.sheets[0].rows[1].cells[1].value = null;
    f.library.save(f.id, current.version, workbook);
    const { record } = f.plan({ ...f.request(), workbookReferences: [f.selection(1)] });
    assert.equal(record.planned.length, 0); assert.deepEqual(record.refused.map(row => row.code), ["input-invalid"]);
    assert.deepEqual(f.database.authority.runs.listByWorkflow(descriptor.id), []);
  });

  it("refuses normalized duplicate identities and active runs without dropping selected entries", async () => {
    const f = await fixture(), request = f.request([first, first.toUpperCase()]);
    request.workbookReferences = [f.selection(1), f.selection(2, "people", "upper")];
    const { record } = f.plan(request);
    assert.equal(record.planned.length, 1);
    assert.deepEqual(record.refused.map(row => [row.entry, row.code]), [[2, "active-run-exists"]]);
    assert.equal(f.start(record).length, 1);
    const active = f.plan(); assert.equal(active.record.planned.length, 0);
    assert.deepEqual(active.record.refused.map(row => row.code), ["active-run-exists"]);
  });

  it("refuses stale writable confirmation and admits a fresh selection of the edited current version", async () => {
    const f = await fixture(), { record } = f.plan();
    const current = f.library.read(f.id), workbook = structuredClone(current.workbook);
    workbook.sheets[0].rows[1].cells[1].value = "Edited master";
    f.library.save(f.id, current.version, workbook);
    const refused = f.kernel.execute(world.startCommand(record));
    assert.equal(refused.state, "rejected");
    if (refused.state === "rejected") assert.equal(refused.code, "replan-required");
    assert.equal(f.database.authority.startPlans.get(record.startPlanId)?.consumedBy, undefined);
    assert.deepEqual(f.database.authority.runs.listByWorkflow(descriptor.id), []);
    assert.equal(f.repository.lastUsed(descriptor.id), undefined);
    assert.deepEqual(f.writeCalls, []); assert.deepEqual(f.workerCalls, []);
    const fresh = f.plan(), run = f.start(fresh.record)[0];
    assert.deepEqual(run.input.parsed, fresh.record.planned[0].input);
    const input = OnboardingCanonicalValueSchema.parse(run.input.parsed.value);
    assert.ok(input.roster.state === "resolved");
    assert.equal(input.roster.row.references.legalName, "Edited master");
    const reference = RunWorkbookReferenceSchema.parse(run.input.workbookReferences?.[0].value);
    assert.equal(reference.request.expectedVersion, f.library.read(f.id).version);
  });
});

it("reconciles the original Start after a historically supported Recover journals a same-session successor", async () => {
  const h = await sourceBoundHarness(failedSourceReadDescriptor, world => sourceBoundReadStores(world, [2]));
  try {
    const command = StartCommandRequestSchema.parse(h.command(h.proposal()));
    const result = h.kernel.execute(command);
    const id = singleAppliedRunId(result);
    const root = h.database.authority.runs.get(id);
    assert.ok(root?.sessionId);
    assert.equal((await h.execute(root)).state, "failed");
    const failed = h.fresh(root);
    const recovery = recordHistoricalRecover(h, h.descriptor, world.runCommand("recover-run", id, failed.version));
    const [recoveredId] = appliedRunIds(recovery).filter(runId => runId !== id);
    const recovered = h.database.authority.runs.get(recoveredId);
    assert.ok(recovered?.envelope.continuation);
    assert.equal(recovered.envelope.retryOf, id);
    assert.equal(recovered.sessionId, root.sessionId);
    assert.equal(h.database.authority.lifecycleJournal.findRunOrigin(recoveredId)?.operation, "recover");
    const position = h.database.changes.capturedChangeKey();
    assert.deepEqual(readReceipt(h.database, command),
      { state: "recorded", commandFingerprint: startCommandFingerprint(command), dryRun: false, result });
    assert.deepEqual(h.database.changes.capturedChangeKey(), position);
    assertSuccessorAuditRequired(h.database, command, { commandId: recovery.commandId, runId: recoveredId });
  } finally {
    await h.dispose();
  }
});
