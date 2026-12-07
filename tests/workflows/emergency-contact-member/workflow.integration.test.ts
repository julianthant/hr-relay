import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach,it } from "vitest";
import { taskStoreRegistry } from "../../../src/backend/app/registries/task-registry.js";
import { readApprovedOcrRecordTask } from "../../../src/backend/processing/ocr/tasks/read-approved-record.js";
import { createWriteSequencer } from "../../../src/backend/runtime/writes/write-sequencer.js";
import { createNoteTimelineWriter } from "../../../src/backend/storage/events/note-timeline-writer.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { dryRunPreviewForLogs } from "../../../src/backend/runs/queries/run-logs-dry-run.js";
import { ucpathDriver } from "../../../src/backend/systems/ucpath/driver-declaration.js";
import { createDeterministicUcpathContactPage } from "../../../src/backend/systems/ucpath/driver/contact-fake.js";
import { interpretContactPage, stageContactPlanWithPort } from "../../../src/backend/systems/ucpath/driver/contact-operation.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../src/backend/systems/ucpath/driver/fake.js";
import { ucpathSession } from "../../../src/backend/systems/ucpath/session-provider.js";
import { probeEmergencyContactTask } from "../../../src/backend/systems/ucpath/tasks/match-emergency-contact-plan.js";
import { readEmergencyContactsTask } from "../../../src/backend/systems/ucpath/tasks/read-emergency-contacts.js";
import { saveEmergencyContactTask } from "../../../src/backend/systems/ucpath/tasks/save-emergency-contact.js";
import { stageEmergencyContactTask } from "../../../src/backend/systems/ucpath/tasks/stage-emergency-contact.js";
import { verifyEmergencyContactTask } from "../../../src/backend/systems/ucpath/tasks/verify-emergency-contact-plan.js";
import { OcrApprovalReadResultSchema } from "../../../src/models/processing/ocr/approved-snapshot.js";
import { RunDelegatedDryRunPreviewResultSchema, RunDryRunPreviewResultSchema } from "../../../src/models/run/result.js";
import type { UcpathContactPageSnapshot } from "../../../src/models/ui/ucpath-emergency-contact.js";
import { UcpathContactPageSnapshotSchema } from "../../../src/models/ui/ucpath-emergency-contact.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { EMERGENCY_CONTACT_MEMBER_EXAMPLE } from "../../../src/models/workflows/emergency-contact-member/input.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { approvedEmergencyContact,contactEffect,planEmergencyContact } from "../../../src/rules/ucpath/emergency-contact.js";
import { defineBrowserStore,defineServiceStore,defineTaskStoreRegistry,type RegisteredTaskStore } from "../../../src/workflow-kit/task-registry.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { emergencyContactMemberStore } from "../../../src/workflows/emergency-contact-member/task-registry.js";
import { emergencyContactMemberWorkflow } from "../../../src/workflows/emergency-contact-member/workflow.js";
import { testRunLifecycle } from "../../support/fixtures/run-lifecycle-fixtures.js";
import fixture from "../../support/fixtures/ui/ucpath/emergency-contact.fixture.json";
import { canonicalChildExecution } from "../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../support/helpers/backend/run-executor-world.js";
import { seedUnknownContactWrite } from "../../support/helpers/backend/unknown-contact-write.js";
import { sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";
import { onbaseFilingFixture } from "../../support/helpers/backend/onbase-filing-fixture.js";
import { onbaseModule } from "../../support/helpers/registered-workflows.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);
const compiled = compileWorkflow(emergencyContactMemberWorkflow);
const approved = EMERGENCY_CONTACT_MEMBER_EXAMPLE;
const contact = approvedEmergencyContact(approved.record);
const desired = contactEffect(contact);

async function memberFixture(options: { rows?: UcpathContactPageSnapshot["rows"]; dryRun?: boolean; unknownProbe?: boolean; captureFailure?: boolean; priorWrite?: "attempting" | "parked"; advanceBetweenEntriesMs?: number; sourcePage?: number | null } = {}) {
  const browser = defineBrowserStore("ucpath", ucpathDriver, ucpathSession, { readContacts: readEmergencyContactsTask,
    stageContact: stageEmergencyContactTask, probeContact: probeEmergencyContactTask, verifyContact: verifyEmergencyContactTask, saveContact: saveEmergencyContactTask });
  const service = defineServiceStore("ocr", { readRecord: readApprovedOcrRecordTask });
  const entries: readonly RegisteredTaskStore[] = [...taskStoreRegistry.stores.filter(store => !["ucpath", "ocr", "workflow:emergency-contact-member"].includes(store.namespace)), browser, service, emergencyContactMemberStore];
  const tasks = entries.flatMap(store => Object.values(store.tasks));
  const stores = defineTaskStoreRegistry(entries, { scenarioIds: [...new Set(tasks.flatMap(task => task.contract.scenarios))], tasks: tasks.map(task => ({ id: task.contract.id, effect: task.contract.effect })) });
  const page = UcpathContactPageSnapshotSchema.parse({ ...fixture.page, rows: options.rows ?? fixture.page.rows, totalRows: (options.rows ?? fixture.page.rows).length });
  const ports: ReturnType<typeof createDeterministicUcpathContactPage>[] = [], captures: UcpathContactPageSnapshot[] = [];
  let reads = 0, providerCalls = 0;
  const filing = await onbaseFilingFixture();
  const sessions = sessionFactoryHarness({ onbase: filing.session(() => h.authority.clock), ucpath: () => {
    const port = createDeterministicUcpathContactPage({ initial: page }); ports.push(port);
    const driver = createDeterministicUcpathPersonOrgDriver(undefined, undefined, port);
    return { ...driver, async readEmergencyContacts(input: Parameters<typeof driver.readEmergencyContacts>[0]) {
      const set = await driver.readEmergencyContacts(input); reads++;
      return options.unknownProbe === true && reads > 1 ? { ...set, rows: set.rows.map(row => row.kind === "contact" ? { ...row, effect: { ...row.effect, phone: "2025550101" } } : row) } : set;
    } };
  } });
  const h = await world.executorHarness({ descriptor: compiled.descriptor, stores, sessions, screenshotCapture: { capture: async context => {
    assert.equal(context.screenshot.state, "available");
    const port = ports.at(-1); assert.ok(port);
    const snapshot = await port.snapshot(); captures.push(snapshot);
    if (options.captureFailure === true && snapshot.observation === "staged") throw new Error("fixture-final-capture-failed");
  } } });
  const { database, clock, path } = h.authority;
  const sequencer = createWriteSequencer({ lifecycle: testRunLifecycle(database, clock), stores, authority: database,
    sessions: h.manager, emitter: h.deps.emitter, clock, ids: { uuid: randomUUID }, scheduler: h.scheduler, taskDeadlineMs: 60_000,
    operator: "local-operator", log: h.deps.log });
  const taskNotes = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock });
  const execution = canonicalChildExecution({ ...h.deps, taskNotes, writeSequencer: sequencer, artifacts: filing.artifacts, providers: {
    configSnapshots: database.authority.configSnapshots, idFactory: { next: () => randomUUID() }, adapters: {
      "ocr.approved-snapshot": { capability: "ocr.approved-snapshot", async invoke(_request, options) {
        providerCalls++;
        return { response: { state: "produced", value: { schemaHash: deriveSchemaHash(OcrApprovalReadResultSchema, "output"), value: { state: "record", record: approved.record } } },
          evidence: { summary: "Synthetic isolated approved member", capturedAt: IsoInstantSchema.parse(clock.now().toISOString()), providerRequestId: options.requestId } };
      } },
    },
  } }, database, path, id => id === compiled.descriptor.id ? compiled.descriptor : id === "onbase" ? onbaseModule.descriptor : undefined);
  const prior = options.priorWrite === undefined ? undefined : seedUnknownContactWrite(database, { ...contact, plan: planEmergencyContact(interpretContactPage(page, contact), desired) }, clock.now().toISOString(), options.priorWrite === "parked");
  const run = execution.start(compiled.descriptor, { ...approved, document: filing.document, sourcePage: options.sourcePage === undefined ? 2 : options.sourcePage }, { dryRun: options.dryRun ?? true });
  let result: Awaited<ReturnType<typeof execution.execute>>;
  if (options.advanceBetweenEntriesMs === undefined) result = await execution.execute(run, world.SIGNAL);
  else {
    const first = await execution.step(run, world.SIGNAL);
    assert.equal(first.outcome.state, "yielded-delegation");
    clock.advanceWall(options.advanceBetweenEntriesMs); clock.advanceMonotonic(options.advanceBetweenEntriesMs);
    const rest = await execution.execute(run, world.SIGNAL);
    result = { ...rest, outcomes: [first.outcome, ...rest.outcomes] };
  }
  const children = database.authority.runs.listChildren(run.envelope.runId);
  const failures = database.authority.failures.listByRun(run.envelope.runId);
  const stored = database.authority.runResults.get(run.envelope.runId);
  return { ...h, database, run, result, failures, ports, captures, providerCalls, reads, prior, execution, stores, filing, children,
    preview: () => { assert.ok(stored); return RunDelegatedDryRunPreviewResultSchema.parse(stored.result.value); },
    assertNoWrites() {
      for (const runId of [run.envelope.runId, ...children.map(child => child.envelope.runId)]) {
        assert.deepEqual(database.authority.writeIntents.listByRun(runId), []);
        assert.deepEqual(database.authority.writeIntents.countDryRunEvidenceByRun(runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
      }
      assert.ok(h.emitter.events().every(event => event.t !== "transaction.fenced"));
      assert.equal(filing.imports(), 0);
      const date = clock.now().toISOString().slice(0, 10);
      assert.deepEqual(createTransactionHistory(database.authority).query({ from: date, to: date, runId: run.envelope.runId }).rows, []);
      assert.ok(ports.every(port => !("save" in port) && !("commit" in port)));
    },
  };
}

it("emergency-contact/dry-run — previews ordered primary demotion and addition with original and final captures and zero writes", async () => {
  const f = await memberFixture();
  assert.deepEqual(f.failures.map(failure => ({ code: failure.code, summary: failure.summary })), []);
  assert.deepEqual(f.result.outcomes.map(outcome => outcome.state), ["yielded-delegation", "done", "done"], "the member yields to its filing child and is re-entered once");
  assert.equal(f.children.length, 1);
  const child = f.children[0]; assert.ok(child);
  assert.equal(child.envelope.workflow, "onbase"); assert.equal(child.envelope.dryRun, true);
  assert.deepEqual(child.input.parsed.value, { ucpathId: contact.emplId, referenceName: contact.expectedName, document: f.filing.document, sourcePage: 2 });
  assert.ok(f.filing.pages.some(page => page.actions.includes("fill:form:UCPath ID") || page.actions.some(action => action.startsWith("fill:"))), "the filing staged its keywords");
  const preview = f.preview(), step = preview.steps.find(step => step.state === "transaction-preview");
  assert.deepEqual(preview.steps.filter(entry => entry.state === "delegation-preview").map(entry => entry.nodeId), ["onbase-filing"]);
  assert.ok(step?.state === "transaction-preview");
  assert.equal(step.preview.outcome.state, "would-prepare");
  assert.ok(f.captures.some(page => page.observation === "persisted" && page.rows[0]?.primary));
  assert.ok(f.captures.some(page => page.observation === "staged" && page.rows[0]?.primary === false && page.rows[1]?.primary));
  assert.ok(f.captures.some(page => page.observation === "staged" && page.rows[1]?.address?.country === "United States"));
  assert.ok(f.ports.some(port => port.actions.includes("demote-primary:0")));
  f.assertNoWrites();
});
it("shared-page — a member whose page another record already files previews its Save with no filing child or Import", async () => {
  const f = await memberFixture({ sourcePage: null });
  assert.deepEqual(f.failures, []);
  assert.deepEqual(f.children, []);
  assert.deepEqual(f.result.outcomes.map(outcome => outcome.state), ["done"]);
  assert.equal(f.database.authority.runs.get(f.run.envelope.runId)?.lifecycle.state, "terminal");
  const stored = f.database.authority.runResults.get(f.run.envelope.runId); assert.ok(stored);
  const preview = RunDryRunPreviewResultSchema.parse(stored.result.value);
  assert.equal(preview.coverage.state, "full");
  assert.ok(preview.steps.some(step => step.state === "transaction-preview"));
  f.assertNoWrites();
});
it("emergency-contact/unambiguous-addition — prepares the approved primary without demotion when none exists", async () => {
  const rows = UcpathContactPageSnapshotSchema.parse(fixture.page).rows.map(row => ({ ...row, primary: false }));
  const f = await memberFixture({ rows });
  assert.deepEqual(f.failures, []);
  assert.ok(f.ports.some(port => port.actions.includes("fill-name:1")));
  assert.ok(f.ports.every(port => !port.actions.some(action => action.startsWith("demote-primary"))));
  f.assertNoWrites();
});
it("emergency-contact/exact-existing-effect — uses actual protected presence and skips preparation", async () => {
  const rows = UcpathContactPageSnapshotSchema.parse(fixture.page).rows;
  rows[0] = { ...rows[0], primary: false };
  rows[1] = { ...matchingPrimaryRow("United States"), rowIndex: 1 };
  const f = await memberFixture({ rows });
  assert.deepEqual(f.failures, []);
  const step = f.preview().steps.find(step => step.state === "transaction-preview");
  assert.ok(step?.state === "transaction-preview");
  assert.equal(step.preview.outcome.state, "already-present");
  assert.ok(f.ports.every(port => !port.actions.some(action => /^(fill|demote|add)/u.test(action))));
  f.assertNoWrites();
});
it("emergency-contact/already-present-logs — Logs count a satisfied UCPath Save and OnBase Import as done and name the system", async () => {
  const rows = UcpathContactPageSnapshotSchema.parse(fixture.page).rows;
  rows[0] = { ...rows[0], primary: false };
  rows[1] = { ...matchingPrimaryRow("United States"), rowIndex: 1 };
  const f = await memberFixture({ rows });
  const runs = f.database.authority.runs, child = f.children[0];
  assert.ok(child);
  const resolve = (id: string) => id === compiled.descriptor.id ? compiled.descriptor : id === "onbase" ? onbaseModule.descriptor : undefined;
  type StoredResult = ReturnType<typeof f.database.authority.runResults.get>;
  const logs = (runId: string, runResults: { get(id: string): StoredResult }) => {
    const run = runs.get(runId); assert.ok(run);
    const preview = dryRunPreviewForLogs({ canonical: { descriptors: { resolve }, database: { authority: { runResults } } },
      authority: { getRun: id => runs.get(id) } }, run, undefined);
    assert.ok(preview?.state === "available");
    return preview.stages;
  };
  const stored = { get: (id: string) => f.database.authority.runResults.get(id) };
  const save = logs(f.run.envelope.runId, stored).find(stage => stage.id === "contact-preview");
  assert.deepEqual({ state: save?.state, detail: save?.detail, submitNotClicked: save?.submitNotClicked },
    { state: "exercised", detail: "Already in UCPath; the form was not staged.", submitNotClicked: undefined });
  const filing = logs(child.envelope.runId, stored).find(stage => stage.id === "import-document");
  assert.ok(filing);
  assert.deepEqual({ state: filing.state, submitNotClicked: filing.submitNotClicked }, { state: "exercised", submitNotClicked: true });
  const childResult = f.database.authority.runResults.get(child.envelope.runId); assert.ok(childResult);
  const childPreview = RunDryRunPreviewResultSchema.parse(childResult.result.value);
  const filed = { ...childPreview, steps: childPreview.steps.map(step => step.state === "transaction-preview" && step.nodeId === "import-document"
    ? { ...step, preview: { ...step.preview, outcome: { state: "already-present" as const, proofSource: "live-probe" as const } } } : step) };
  const already = logs(child.envelope.runId, { get: () => ({ ...childResult, result: { ...childResult.result, value: filed } }) })
    .find(stage => stage.id === "import-document");
  assert.ok(already);
  assert.equal(already.state, "exercised");
  assert.ok(already.detail.startsWith("Already filed in OnBase; the import was not staged."));
  f.assertNoWrites();
});

function matchingPrimaryRow(country: string): UcpathContactPageSnapshot["rows"][number] {
  assert.ok(desired.address.kind === "explicit");
  return {
    rowIndex: 0, name: desired.name, relationship: desired.relationship, primary: true, phone: desired.phone ?? "",
    sameAddressAsEmployee: false, address: { ...desired.address.fields, country },
  };
}

it("previews Save and filing when the form omits the country of an exact US primary", async () => {
  assert.ok(desired.address.kind === "explicit");
  assert.equal(desired.address.fields.country, null);
  const f = await memberFixture({ rows: [matchingPrimaryRow("United States")] });
  assert.deepEqual(f.failures.map(failure => ({ code: failure.code, node: failure.nodeId })), []);
  const preview = f.preview();
  const step = preview.steps.find(entry => entry.state === "transaction-preview");
  assert.ok(step?.state === "transaction-preview");
  assert.equal(step.preview.outcome.state, "already-present");
  assert.deepEqual(preview.steps.filter(entry => entry.state === "delegation-preview").map(entry => entry.nodeId), ["onbase-filing"]);
  assert.ok(f.ports.every(port => !port.actions.some(action => /^(fill|demote|add)/u.test(action))));
  f.assertNoWrites();
});
it("refuses to stage a contact plan whose country is missing before changing any row", async () => {
  const page = UcpathContactPageSnapshotSchema.parse(fixture.page);
  const port = createDeterministicUcpathContactPage({ initial: page });
  const plan = planEmergencyContact(interpretContactPage(page, contact), desired);
  assert.ok(plan.state === "prepare" && plan.effect.address.kind === "explicit");
  assert.equal(plan.effect.address.fields.country, null);
  await assert.rejects(stageContactPlanWithPort(port, contact, plan), /contact-plan-refused/u);
  assert.ok(port.actions.every(action => action === "snapshot"));
});
it.each([
  { label: "a non-US country", reason: "contact-conflict", rows: [matchingPrimaryRow("Canada")] },
  { label: "two possible matches", reason: "ambiguous-contact", rows: [matchingPrimaryRow("United States"),
    { ...matchingPrimaryRow("United States"), rowIndex: 1, primary: false }] },
  { label: "a different phone", reason: "contact-conflict", rows: [{ ...matchingPrimaryRow("United States"), phone: "2025550101" }] },
])("refuses a saved contact set with $label when the form omits the country", async ({ rows, reason }) => {
  const f = await memberFixture({ rows });
  assert.equal(f.failures[0]?.code, "CONTACT_PLAN_REFUSED");
  assert.equal(f.failures[0]?.nodeId, "contact-plan");
  assert.ok(f.failures[0]?.summary.includes(reason));
  assert.deepEqual(f.children, []);
  assert.ok(f.ports.every(port => !port.actions.some(action => /^(fill|demote|add)/u.test(action))));
  f.assertNoWrites();
});
it("emergency-contact/conflict-refused — refuses multiple primaries before preparation", async () => {
  const rows = UcpathContactPageSnapshotSchema.parse(fixture.page).rows;
  rows[1] = { ...rows[0], rowIndex: 1, name: "Another Primary" };
  const f = await memberFixture({ rows });
  assert.equal(f.failures[0]?.code, "CONTACT_PLAN_REFUSED");
  assert.match(f.failures[0]?.summary ?? "", /multiple-primary-contacts/u);
  assert.deepEqual(f.children, [], "a refused Save admits no filing child");
  assert.ok(f.ports.every(port => !port.actions.some(action => /^(fill|demote|add)/u.test(action))));
  f.assertNoWrites();
});
it("emergency-contact/unknown — refuses an unknown full-set probe without preparing or submitting", async () => {
  const f = await memberFixture({ unknownProbe: true });
  assert.equal(f.failures[0]?.nodeId, "contact-preview");
  assert.ok(f.reads >= 2);
  assert.match(f.failures[0]?.summary ?? "", /is indeterminate/u);
  assert.deepEqual(f.children, [], "an UNKNOWN probe admits no filing child");
  assert.ok(f.ports.every(port => !port.actions.some(action => /^(fill|demote|add)/u.test(action))));
  f.assertNoWrites();
});
it("fails the preview when its final full-set capture fails", async () => {
  const f = await memberFixture({ captureFailure: true });
  assert.ok(f.failures.length > 0);
  assert.ok(f.captures.some(page => page.observation === "staged"));
  f.assertNoWrites();
});

for (const status of ["attempting", "parked"] as const) it(`refuses a persisted ${status} permanent key without a new probe, preparation, attempt or submission`, async () => {
  const f = await memberFixture({ priorWrite: status });
  assert.ok(f.prior);
  assert.equal(f.prior.status, status);
  assert.equal(f.failures[0]?.nodeId, "contact-preview");
  assert.match(f.failures[0]?.summary ?? "", status === "attempting" ? /mid-submit/u : /parked/u);
  assert.deepEqual(f.children, [], "an unresolved prior Save admits no filing child");
  assert.equal(f.reads, 1);
  assert.ok(f.ports.every(port => !port.actions.some(action => /^(fill|demote|add)/u.test(action))));
  assert.deepEqual(f.database.authority.writeIntents.get(f.prior.writeIntentId), f.prior);
  assert.equal(f.database.authority.writeAttempts.get(f.prior.currentAttemptId)?.outcome.state, status);
  f.assertNoWrites();
});

it("re-enters after the filing child an hour later without failing, clicking or re-reading stale scope", async () => {
  const f = await memberFixture({ advanceBetweenEntriesMs: 60 * 60_000 });
  assert.deepEqual(f.failures.map(failure => ({ code: failure.code, summary: failure.summary })), []);
  assert.deepEqual(f.result.outcomes.map(outcome => outcome.state), ["yielded-delegation", "done", "done"]);
  assert.equal(f.database.authority.runs.get(f.run.envelope.runId)?.lifecycle.state, "terminal");
  assert.deepEqual(f.preview().steps.filter(entry => entry.state === "delegation-preview").map(entry => entry.nodeId), ["onbase-filing"]);
  f.assertNoWrites();
});
