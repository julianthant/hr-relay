import { boundProfileAdmission } from "../../../support/helpers/admission-fixture.js";
import { bindFixtureLogFiles } from "../../../support/helpers/storage/captured-logs.js";
import assert from "node:assert/strict";
import { afterAll, afterEach, describe, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createOnboardingRunWorld } from "../../../support/helpers/backend/onboarding-run-world.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { readRunDetail, resolveGateArmAnswer } from "../../../../src/backend/runs/queries/run-detail.js";
import { readRunSection } from "../../../../src/backend/runs/queries/run-sections.js";
import { explainRunFrom } from "../../../../src/backend/app/composition/explain-compose.js";
import { readRerunValues } from "../../../../src/backend/runs/start/rerun-values.js";
import { GateArmAnswerRequestSchema } from "../../../../src/rules/commands/commands.js";
import { createOperatorProjection, createOperatorRunDetail } from "../../../../src/backend/app/composition/dashboard/operator.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { SearchPersonMatchOutputSchema } from "../../../../src/models/systems/ucpath/search-person-match.js";
import { CrmReadHireData } from "../../../../src/models/systems/crm/read-hire-data.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import { readTimelineRecords } from "../../../../src/backend/storage/events/timeline-reader.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { onboardingWorkflow } from "../../../../src/workflows/onboarding/workflow.js";
import { childWorkflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
import * as i9LookupIdentity from "../../../../src/models/workflows/i9-lookup/input.js";
import { i9LookupItemId } from "../../../../src/workflows/onboarding/steps/i9-search/step.js";

const descriptor = compileWorkflow(onboardingWorkflow).descriptor;

describe("the run-detail route at Onboarding's hire review", () => {
  const runWorld = createOnboardingRunWorld();
  afterAll(runWorld.close);
  afterEach(runWorld.cleanup);

  it("resumes a protected Onboarding invocation with its pre-upgrade I-9 child", async () => {
    const firstName = "Saffrin", lastName = "Zinnel";
    const hit = { emplId: "10800001", name: "Other, Person" };
    const personMatch = SearchPersonMatchOutputSchema.parse({ hits: [hit], confirmed: [], dropped: [{ ...hit, reason: "Last name does not match" }] });
    const f = await runWorld.executionFixture(false, { match: "unique", selectedRow: true, dryRun: true, personMatch,
      legalName: `${lastName}, ${firstName}`, protectedSubmissionBindings: [
        { kind: "test-data-local", inputPath: "email", name: "onboardingCanaryRosterRow", sourceId: randomUUID() },
      ] });
    const root = f.start(), runId = root.envelope.runId;
    const signal = new AbortController().signal;
    const beforeUpgrade = vi.spyOn(i9LookupIdentity, "onboardingI9CanaryNames").mockReturnValue([]);
    try {
      assert.equal((await f.rawExecution.step(root, signal)).outcome.state, "yielded-delegation");
    } finally {
      beforeUpgrade.mockRestore();
    }
    const [child] = f.database.authority.runs.listChildren(runId);
    assert.ok(child);
    assert.equal(child.envelope.itemId, i9LookupItemId({ firstName, lastName }));
    assert.deepEqual(child.input.parsed.protectedBindings, []);
    const before = f.database.authority.delegationManifests.listByParentRun(runId);
    assert.equal(before.length, 1);

    const resumed = await f.rawExecution.execute(root, signal);
    assert.ok(resumed.run?.lifecycle.state === "parked-gate" && resumed.run.lifecycle.gateId === "hire-review",
      JSON.stringify({ lifecycle: resumed.run?.lifecycle, failures: f.database.authority.failures.listByRun(runId)
        .map(({ code, nodeId }) => ({ code, nodeId })) }));
    assert.deepEqual(f.database.authority.delegationManifests.listByParentRun(runId), before);
    const children = f.database.authority.runs.listChildren(runId);
    assert.deepEqual(children.map(run => run.envelope.runId), [child.envelope.runId]);
    assert.deepEqual(f.calls.filter(({ system }) => system === "i9"), [{ system: "i9", input: { firstName, lastName } }]);
    const [settled] = children;
    assert.ok(settled);
    assert.equal(f.database.authority.runs.updatePresentation({ runId: settled.envelope.runId, expectedVersion: settled.version,
      displayName: `${lastName}, ${firstName} lookup`, now: f.clock.now().toISOString() }).state, "applied");
    const lookup = childWorkflowModuleOf("onboarding", "i9-lookup").descriptor;
    const reader = testRunService(f.database, f.clock);
    using logFiles = bindFixtureLogFiles(f.database, { path: f.profilePath, stateRoot: f.stateRoot, admission: boundProfileAdmission(f.profilePath) }, true);
    const timeline = { ...f.database.authority.timelineEvents, ...logFiles.reader };
    const projection = createOperatorProjection({ database: f.database, timeline, stateRoot: f.stateRoot, clock: f.clock, reader, appVersion: "0.1.0",
      descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(f.database.authority),
      descriptors: { resolve: id => [descriptor, lookup].find(candidate => candidate.id === id) } });
    projection.ingestFromTimeline();
    const row = projection.queueSurface(settled.envelope.runId);
    assert.ok(row);
    assert.equal(row.title, "Protected test subject");
    assert.equal(row.displayName.state, "absent");
    assert.doesNotMatch(JSON.stringify(row), /saffrin|zinnel/iu);
  });

  it.each([true, false])("serves a delegated I-9 Lookup with canary protection %s", async protectedRun => {
    const firstName = "Saffrin", lastName = "Zinnel";
    const hit = { emplId: "10800001", name: "Other, Person" };
    const personMatch = SearchPersonMatchOutputSchema.parse({ hits: [hit], confirmed: [], dropped: [{ ...hit, reason: "Last name does not match" }] });
    const f = await runWorld.executionFixture(false, { match: "unique", selectedRow: true, dryRun: true, personMatch,
      legalName: `${lastName}, ${firstName}`, ...(protectedRun ? { protectedSubmissionBindings: [
        { kind: "test-data-local", inputPath: "email", name: "onboardingCanaryRosterRow", sourceId: randomUUID() },
      ] } : {}) });
    const root = f.start();
    const parked = await f.rawExecution.execute(root, new AbortController().signal);
    assert.ok(parked.run?.lifecycle.state === "parked-gate" && parked.run.lifecycle.gateId === "hire-review",
      JSON.stringify({ lifecycle: parked.run?.lifecycle, failures: f.database.authority.failures.listByRun(root.envelope.runId)
        .map(({ code, nodeId }) => ({ code, nodeId })) }));
    const [child] = f.database.authority.runs.listChildren(root.envelope.runId);
    assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "done");
    assert.equal(child.envelope.workflow, "i9-lookup");
    assert.deepEqual(f.calls.filter(({ system }) => system === "i9"), [{ system: "i9", input: { firstName, lastName } }]);
    const runId = child.envelope.runId;
    const note = "Lookup checked the subject";
    const subject = `${firstName} ${lastName} reviewed for lookup`;
    createNoteTimelineWriter({ repository: f.database.authority.timelineEvents, clock: f.clock, pid: 999 }).emitNote({
      workflow: child.envelope.workflow, level: "step", message: note,
      address: { runId, traceId: child.envelope.traceId, spanPath: child.envelope.traceId, attempt: child.envelope.attempt },
      fields: [{ key: "subject", classification: "sensitive-hr", transform: "allow", value: subject }],
    });
    const { traceId, attempt, workflow } = child.envelope;
    const at = child.lifecycle.endedAt;
    const upperName = firstName.toUpperCase();
    const attachment = `scan${upperName}01.pdf`;
    const splitAttachment = `scan${upperName.slice(0, 3)}-${upperName.slice(3)}01.pdf`;
    f.database.authority.timelineEvents.append({ schemaVersion: 1, eventId: randomUUID(), workflow,
      scope: { kind: "run", runId }, occurredAt: at, recordedAt: at, retentionDate: at.slice(0, 10), source: { kind: "native" },
      payload: { kind: "note", note: { pid: 999, workflow, runId, traceId, spanPath: traceId, attempt, ts: at, level: "step",
        message: "Lookup evidence", fields: [
          { key: "attachment", kind: "basename", value: attachment },
          { key: "splitAttachment", kind: "basename", value: splitAttachment },
        ] } } });
    const lookup = childWorkflowModuleOf("onboarding", "i9-lookup").descriptor;
    const descriptors = { resolve: (id: string) => [descriptor, lookup].find(candidate => candidate.id === id) };
    const reader = testRunService(f.database, f.clock);
    using logFiles = bindFixtureLogFiles(f.database, { path: f.profilePath, stateRoot: f.stateRoot, admission: boundProfileAdmission(f.profilePath) }, true);
    const timeline = { ...f.database.authority.timelineEvents, ...logFiles.reader };
    const projection = createOperatorProjection({ database: f.database, timeline, stateRoot: f.stateRoot, clock: f.clock, reader, appVersion: "0.1.0",
      descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(f.database.authority), descriptors });
    projection.ingestFromTimeline();
    const deps = createOperatorRunDetail({ database: f.database, timeline, stateRoot: f.stateRoot, projection, runReader: reader,
      canonical: { database: f.database, reader, descriptors } });
    const [queued] = readTimelineRecords(f.database.authority.timelineEvents, 0, runId).records.flatMap(({ payload }) =>
      payload.kind === "span" && payload.event.t === "run.queued" ? [payload.event] : []);
    const title = protectedRun ? "Protected test subject" : `${lastName}, ${firstName}`;
    assert.equal(queued?.title, "Run queued");
    assert.equal(queued.subtitle, undefined);
    assert.equal(projection.queueSurface(runId)?.title, title);
    const detail = await readRunDetail(deps, runId);
    assert.equal(detail.header.title, title);
    const rerun = readRerunValues({ database: f.database, reader, descriptors }, { runId, expectedVersion: child.version });
    assert.ok(rerun.state === "available");
    assert.deepEqual(rerun.snapshot.sourceInput, protectedRun ? { state: "unavailable", reason: "protected" }
      : { state: "available", value: { firstName, lastName } });
    const logs = await readRunSection(deps, runId, "logs");
    const assertLookupLogs = () => {
      assert.ok(logs.section === "logs");
      const logged = logs.payload.notes.find(entry => entry.message === note);
      assert.deepEqual(logged?.fields, [{ key: "subject", kind: "text", value: protectedRun ? "Protected test subject" : subject }]);
      assert.deepEqual(logs.payload.notes.find(entry => entry.message === "Lookup evidence")?.fields, [
        { key: "attachment", kind: "basename", value: protectedRun ? "Protected test subject" : attachment },
        { key: "splitAttachment", kind: "basename", value: protectedRun ? "Protected test subject" : splitAttachment },
      ]);
      if (protectedRun) assert.doesNotMatch(JSON.stringify({ detail, rerun, logs }), /saffrin|zinnel/iu);
    };
    assertLookupLogs();
  });

  it("serves a new hire whose every UCPath hit is dropped under another name with its decision packet and name parts", async () => {
    const dropped = ["10800001", "10800002", "10800003"].map(emplId => ({ emplId, name: "Other, Person" }));
    const personMatch = SearchPersonMatchOutputSchema.parse({ hits: dropped, confirmed: [], dropped: dropped.map(hit => ({ ...hit, reason: "Last name does not match" })) });
    const f = await runWorld.executionFixture(false, { match: "unique", dryRun: true, legalName: "Fixture  Marie Hire", livedName: "Fix Hire", personMatch }), root = f.start();
    const parked = await f.rawExecution.execute(root, new AbortController().signal);
    assert.ok(parked.run?.lifecycle.state === "parked-gate" && parked.run.lifecycle.gateId === "hire-review");
    const reader = testRunService(f.database, f.clock);
    const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
    using logFiles = bindFixtureLogFiles(f.database, { path: f.profilePath, stateRoot: f.stateRoot, admission: boundProfileAdmission(f.profilePath) }, true);
    const timeline = { ...f.database.authority.timelineEvents, ...logFiles.reader };
    const projection = createOperatorProjection({ database: f.database, timeline, stateRoot: f.stateRoot, clock: f.clock, reader, appVersion: "0.1.0",
      descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(f.database.authority), descriptors });
    projection.ingestFromTimeline();
    const detail = await readRunDetail(createOperatorRunDetail({ database: f.database, timeline, stateRoot: f.stateRoot, projection, runReader: reader,
      canonical: { database: f.database, reader, descriptors } }), root.envelope.runId);
    assert.ok(detail.gate.state === "open" && detail.gate.decision !== undefined, "the served gate carries its decision packet");
    assert.equal(detail.gate.nodeId, "hire-review");
    assert.ok(!detail.availableSections.includes("identity-gate"), "hire review holds no identity review");
    assert.deepEqual(detail.gate.decision.options.map(option => [option.id, option.label, option.hint]),
      [["new-hire", "File as a new hire", undefined]]);
    assert.equal(detail.gate.decision.context, "Legal: last Hire, first Fixture, middle Marie · Preferred: last Hire, first Fix · UCPath: 3 matches, 0 confirmed · Searched: name, DOB · "
      + "Other name: Other, Person (••••0001, Last name does not match) · Other name: Other, Person (••••0002, Last name does not match) · Other name: Other, Person (••••0003, Last name does not match) · If one is this person, cancel and file the rehire by hand in UCPath");

    assert.deepEqual(detail.timeline.events.filter(event => event.native?.nodeId === "hire-review").map(event => [event.label, event.state]), [["gate:hire-review", "blocked"]]);
  });

  it("withholds the protected roster names from the parked run while serving a usable candidate", async () => {
    const rosterLegal = "Fixture Saffrin Hire";
    const livedName = "Zinnel Hire";
    const sameName = { emplId: "10800001", name: "HIRE, FIXTURE SAFFRIN" };
    const other = { emplId: "10800002", name: "Nevermere, Cassiel" };
    const personMatch = SearchPersonMatchOutputSchema.parse({ hits: [sameName, other], confirmed: [],
      dropped: [{ ...sameName, reason: "No Person Org record" }, { ...other, reason: "Last name does not match" }] });
    const rosterEmail = "rehearsalbox@example.test";
    const crmEmail = "RehearsalBox@EXAMPLE.test";
    const f = await runWorld.executionFixture(false, { match: "unique", dryRun: true, mode: "rehire", selectedRow: true, legalName: rosterLegal, livedName, personMatch,
      rosterEmail, crmEmail,
      protectedSubmissionBindings: [{ kind: "test-data-local", inputPath: "email", name: "onboardingCanaryRosterRow", sourceId: randomUUID() }] });
    const root = f.start(), runId = root.envelope.runId;
    const { run } = await f.rawExecution.execute(root, new AbortController().signal);
    assert.ok(run?.lifecycle.state === "parked-gate" && run.lifecycle.gateId === "hire-review",
      JSON.stringify({ lifecycle: run?.lifecycle, failures: f.database.authority.failures.listByRun(runId).map(({ code, nodeId, debug }) => ({ code, nodeId, debug })) }));
    const crmSource = f.database.authority.runCheckpoints.latest(descriptor.id, run.envelope.itemId, "crm-source");
    assert.equal(CrmReadHireData.output.parse(crmSource?.output.value).personalEmail, crmEmail);
    const observed = readTimelineRecords(f.database.authority.timelineEvents, 0, runId).records.flatMap(({ payload }) =>
      payload.kind === "span" && payload.event.t === "data.observed" && payload.event.nodeId === "crm-source"
        ? payload.event.points.flatMap(point => point.values) : []);
    assert.ok(observed.some(value => value.key === "personalEmail" && value.state === "redacted"));
    const reader = testRunService(f.database, f.clock);
    const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
    using logFiles = bindFixtureLogFiles(f.database, { path: f.profilePath, stateRoot: f.stateRoot, admission: boundProfileAdmission(f.profilePath) }, true);
    const timeline = { ...f.database.authority.timelineEvents, ...logFiles.reader };
    const projection = createOperatorProjection({ database: f.database, timeline, stateRoot: f.stateRoot, clock: f.clock, reader, appVersion: "0.1.0",
      descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(f.database.authority), descriptors });
    projection.ingestFromTimeline();
    const trust = createReceiptService({ database: f.database, runReader: reader, descriptors: [descriptor] });
    const deps = createOperatorRunDetail({ database: f.database, timeline, stateRoot: f.stateRoot, projection, runReader: reader, trust,
      canonical: { database: f.database, reader, descriptors } });
    const detail = await readRunDetail(deps, runId);
    const assertCandidateAnswer = () => {
      assert.ok(detail.gate.state === "open" && detail.gate.decision !== undefined);
      const [existing] = detail.gate.decision.options;
      assert.ok(existing?.id === "existing-person" && existing.input?.kind === "candidate" && existing.send?.via === "gate-arm");
      assert.equal(detail.gate.decision.options.length, 1);
      const [row] = existing.input.table.rows;
      assert.ok(row);
      assert.equal(row.name, "Candidate 1");
      const answer = resolveGateArmAnswer(deps, GateArmAnswerRequestSchema.parse({
        commandId: randomUUID(), requestedAt: f.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
        family: "gate", type: "answer-gate-arm",
        target: { runId, gateId: existing.send.gateNodeId, expectedVersion: existing.send.expectedVersion },
        payload: { arm: existing.send.arm, rowId: row.id },
      }), undefined);
      assert.ok(answer.state === "accepted" && answer.request.family === "gate" && answer.request.type === "resolve-gate");
      assert.deepEqual(answer.request.payload.result.value, { decision: "existing-person", emplId: sameName.emplId, confirmedBy: "operator" });
    };
    assertCandidateAnswer();

    const explain = explainRunFrom(f.database, runId);
    assert.equal(explain.openGate.state, "present");
    const queue = projection.queueSurface(runId);
    assert.ok(queue);
    const logs = await readRunSection(deps, runId, "logs");
    const data = await readRunSection(deps, runId, "context-data");
    assert.ok(data.section === "context-data" && data.payload.observations?.some(observation => observation.producer.nodeId === "hire-plan"));
    const workbooks = await readRunSection(deps, runId, "workbook-writes");
    const cancelled = f.rawExecution.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
      requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: { runId, expectedVersion: run.version } });
    assert.equal(cancelled.state, "applied");
    const ended = reader.read(runId);
    assert.ok(ended.state === "present" && ended.run.lifecycle.state === "terminal" && ended.run.lifecycle.outcome === "cancelled");
    const receipt = await readRunSection(deps, runId, "receipt");
    assert.ok(receipt.section === "receipt" && receipt.payload.state === "available");
    assert.ok(receipt.payload.value.observations.some(fact => fact.field === "personalEmail" && fact.state === "satisfied" && fact.value.state === "redacted"));
    const rerun = readRerunValues({ database: f.database, reader, descriptors }, { runId, expectedVersion: ended.run.version });
    assert.ok(rerun.state === "available");
    assert.deepEqual(rerun.snapshot.sourceInput, { state: "unavailable", reason: "protected" });
    assert.equal(rerun.snapshot.spreadsheets, undefined);
    for (const [surface, response] of Object.entries({ detail, queue, explain, logs, data, workbooks, observed, receipt, rerun })) {
      assert.doesNotMatch(JSON.stringify(response), /saffrin|zinnel|nevermere|cassiel|rehearsalbox@example\.test/iu, surface);
    }
  });
});
