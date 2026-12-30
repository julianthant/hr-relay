import { createLogFoldedProjectionWorld } from "../../../support/helpers/backend/log-folded-world.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it, vi } from "vitest";
import { buildRunDetail } from "../../../../src/backend/runs/queries/run-detail.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { claimEventOf, DAY, taskEventsOf, traceOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";

import { onboardingModule, personLookupModule, separationsDescriptor } from "../../../support/helpers/registered-workflows.js";
import { passedApprovalTimeline } from "../../../support/fixtures/dashboard/log-preview/log-fixture.js";
import { runsPlugin } from "../../../../src/backend/assistant/plugins/runs/index.js";
import { AssistantToolRefusal } from "../../../../src/backend/assistant/plugins/plugin.js";
import { createAssistantReferenceTable } from "../../../../src/backend/assistant/references.js";
import { LogIdentityRefusedError } from "../../../../src/backend/runs/commands/refusals.js";
import { projectRunLogs } from "../../../../src/dashboard/state/run-wiring-adapter.js";
import { createRowStore } from "../../../../src/dashboard/client/subscriptions/row-store.js";
import { NativeRunEventWireSchema, NoteWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { DashboardStreamEnvelopeSchema, StreamRowSchema } from "../../../../src/models/dashboard/subscription.js";
import { projectRunTimeline } from "../../../../src/workflow-kit/workflow-definition.js";
import { RunResultRecordSchema, deriveRunResultDigest, deriveTerminalDependencyDigest, deriveCheckpointOutputDigest, deriveCheckpointProvenanceDigest } from "../../../../src/models/run/result.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { checkpointOf, replayCheckpointOf } from "./timeline-evidence-fixture.js";
import { referenceComparisonForGate } from "../../../../src/models/processing/workbooks/reference-fields.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";

const {world, runRecordOf, queuedEventOf, appendOther, seedExitRunShape, CLAIM, cleanup } = createLogFoldedProjectionWorld();

afterEach(cleanup);

function assistantLogsOf(detailOf: () => ReturnType<typeof buildRunDetail>, runId: string) {
  const unused = () => { throw new Error("not read by read_run_logs"); };
  const tool = runsPlugin({ runDetail: detailOf, ucpathCheckResult: unused, search: unused, runReferenceLabel: unused, findLookupRuns: unused,
    notifications: unused, workbooks: unused, attachment: unused, settings: unused, facts: unused }, id => id)
    .tools.find(candidate => candidate.name === "read_run_logs");
  assert.ok(tool?.kind === "read");
  const references = createAssistantReferenceTable(3), run = references.issue("R", runId, "selected run", { expand: runId, version: detailOf().rowRevision });
  const context = { references, signal: new AbortController().signal, actorId: "local-operator", conversationId: randomUUID(),
    operatorText: "", assertCurrent() {}, assertRetainedCurrent() {} };
  return () => tool.invoke({ run, last: 5 }, context);
}

describe("THE run/queue projection", () => {

  it.each([
    { mode: "present", queueStep: "crm-data", queueState: "blocked" },
    { mode: "missing", queueStep: "crm-source", queueState: "done" },
    { mode: "drifted", queueStep: "crm-data", queueState: "blocked" },
  ])("routes the same recorded nodes through Queue, Run Detail, Assistant and live notes ($mode)",
    async ({ mode, queueStep, queueState }) => {
      const source = "crm-source", comparison = "reference-fields-crm-source", gate = "reference-field-review-crm-source";
      const original = onboardingModule.descriptor;
      const descriptor = mode === "missing" ? undefined : mode === "present" ? original : {
        ...original, version: original.version + 1,
        timeline: original.timeline.map(step => ({ ...step,
          nodes: step.nodes.filter(node => node.id !== comparison && node.id !== gate),
        })),
      };
      const descriptors = { resolve: () => descriptor };
      const w = await world({ descriptors });
      queuedEventOf(w, { seed: 1, workflow: original.id, descriptor: original });
      claimEventOf(w, 1);
      taskEventsOf(w, 1, source, "done");
      taskEventsOf(w, 1, comparison, "done");
      const runId = uuidOf(1), traceId = traceOf(1), at = w.clock.now().toISOString();
      w.writer.emit({ t: "gate.opened", ts: at, workflow: original.id, runId, attempt: 1, traceId, spanPath: traceId, gate });
      const enqueuedAt = w.authority.getRun(runId)?.envelope.enqueuedAt;
      assert.ok(enqueuedAt);
      w.authority.put(runRecordOf({ seed: 1, workflow: original.id, descriptor: original, enqueuedAt,
        lifecycle: { state: "parked-gate", gateId: gate, parkedAt: at, resumeAt: gate }, claimGeneration: 1, version: 3 }));

      const pipeline = w.projection.queueSurface(runId)?.pipeline;
      assert.ok(pipeline);
      assert.equal(pipeline.find(step => step.id === queueStep)?.state, queueState);
      assert.ok(pipeline.every(step => !["reference-check", comparison, gate].includes(step.id)));
      const detailOf = () => buildRunDetail({ runReader: w.runReader, stateRoot: w.stateRoot, timeline: w.timeline,
        projection: w.projection, authority: w.authority, descriptors }, runId);
      const detail = detailOf();
      const assertTimelineOwner = () => {
        const owner = detail.timeline.steps?.find(step => step.key === "crm-data");
        if (mode === "missing") {
          assert.equal(detail.timeline.steps, undefined);
          assert.deepEqual(detail.timeline.events.map(event => event.native?.nodeId), [source]);
        } else {
          assert.ok(owner);
          assert.equal(owner.state, "blocked");
          assert.ok(owner.members.some(member => member.nodeId === comparison || member.additionalNodeIds?.some(nodeId => nodeId === comparison)));
          assert.ok(owner.members.some(member => member.nodeId === gate && member.state === "blocked"));
          assert.ok(detail.timeline.steps?.every(step => step.key !== "historical-steps" && step.key !== "reference-check"));
          assert.deepEqual(detail.timeline.events.map(event => [event.native?.nodeId, event.categoryKey]),
            [[source, "crm-data"], [comparison, "crm-data"], [gate, "crm-data"]]);
        }
        return owner;
      };
      const owner = assertTimelineOwner();

      let served = detail;
      const read = assistantLogsOf(() => served, runId);
      const refuses = (error: unknown) => error instanceof AssistantToolRefusal && error.code === "ASSISTANT_READ_UNAVAILABLE";
      if (owner === undefined) await assert.rejects(read, refuses);
      else {
        const result = await read();
        assert.deepEqual(result, { total: 3, steps: [
          { at, label: source, stepLabel: owner.label, state: "done", skipped: null },
          { at, label: comparison, stepLabel: owner.label, state: "done", skipped: null },
          { at, label: `gate:${gate}`, stepLabel: owner.label, state: "blocked", skipped: null },
        ] });
      }

      const undeclared = "reference-fields-unknown-source";
      const note = (nodeId: string, index: number) => {
        const order = 10 + index, eventId = uuidOf(order);
        const native = { eventId, order, runId, attempt: 1, traceId, nodeId, spanPath: `${traceId}/${nodeId}#1` };
        return { ...NoteWireSchema.parse({ native, noteId: eventId, runId, sequence: order, at, level: "info", message: nodeId }),
          native: NativeRunEventWireSchema.parse(native) };
      };
      const notes = [source, comparison, gate, undeclared].map(note);
      const rows = createRowStore();
      rows.open(runId);
      rows.apply([StreamRowSchema.parse({ model: "run-panel", key: runId, value: { state: "available", detail,
        logsPosition: 8, sections: [], logs: { runId, rows: [], nextCursor: { state: "absent", reason: "end-of-page" } },
      } })]);
      const update = DashboardStreamEnvelopeSchema.parse({ type: "run-notes", runId, projectionGeneration: 7, notes });
      assert.equal(update.type, "run-notes");
      rows.applyRunNotes(update);
      const panel = rows.runPanel(runId);
      assert.ok(panel?.state === "available");
      assert.deepEqual(panel.logs.rows.flatMap(row => row.kind === "note" ? [row.note.native?.nodeId] : []), owner === undefined ? [] : [source, comparison, gate]);

      const [event] = detail.timeline.events;
      assert.ok(event?.native);
      served = { ...detail, timeline: { ...detail.timeline, events: [{ ...event,
        native: NativeRunEventWireSchema.parse({ ...event.native, nodeId: undeclared }),
      }] } };
      await assert.rejects(read, refuses);
      if (mode === "present") {
        taskEventsOf(w, 1, undeclared, "done");
        assert.throws(detailOf, LogIdentityRefusedError);
        assert.deepEqual(w.projection.queueSurface(runId)?.pipeline, pipeline);
      }
    });

  it("keeps a recorded reference check in Historical steps when its source was removed", async () => {
    const source = "crm-source", comparison = "reference-fields-crm-source", gate = "reference-field-review-crm-source";
    const original = onboardingModule.descriptor;
    const descriptor = { ...original, version: original.version + 1,
      timeline: original.timeline.map(step => ({ ...step,
        nodes: step.nodes.filter(node => ![source, comparison, gate].includes(node.id)),
      })),
    };
    const descriptors = { resolve: () => descriptor };
    const w = await world({ descriptors });
    queuedEventOf(w, { seed: 1, workflow: original.id, descriptor: original });
    claimEventOf(w, 1);
    taskEventsOf(w, 1, source, "done");
    taskEventsOf(w, 1, comparison, "done");
    const runId = uuidOf(1), traceId = traceOf(1), at = w.clock.now().toISOString();
    w.writer.emit({ t: "gate.opened", ts: at, workflow: original.id, runId, attempt: 1, traceId, spanPath: traceId, gate });
    const enqueuedAt = w.authority.getRun(runId)?.envelope.enqueuedAt;
    assert.ok(enqueuedAt);
    w.authority.put(runRecordOf({ seed: 1, workflow: original.id, descriptor: original, enqueuedAt,
      lifecycle: { state: "parked-gate", gateId: gate, parkedAt: at, resumeAt: gate }, claimGeneration: 1, version: 3 }));

    const detail = buildRunDetail({ runReader: w.runReader, stateRoot: w.stateRoot, timeline: w.timeline,
      projection: w.projection, authority: w.authority, descriptors }, runId);
    const historical = detail.timeline.steps?.filter(step => step.label === "Historical steps") ?? [];
    const referenceEvents = detail.timeline.events.filter(event =>
      event.native?.nodeId === comparison || event.native?.nodeId === gate);
    const queueStep = w.projection.queueSurface(runId)?.pipeline.find(step => step.id === "historical-steps");
    assert.deepEqual({
      categories: historical.map(step => step.key),
      members: (historical[0]?.members ?? []).map(member => [member.nodeId, member.state]).sort(),
      events: referenceEvents.map(event => [event.native?.nodeId, event.categoryKey]),
      queue: [queueStep?.label, queueStep?.state],
    }, {
      categories: ["historical-steps"],
      members: [[source, "done"], [gate, "blocked"], [comparison, "done"]],
      events: [[comparison, "historical-steps"], [gate, "historical-steps"]],
      queue: ["Historical steps", "blocked"],
    });
  });

  it("keeps a re-run node's chip on the CURRENT run attempt when the span path repeats", async () => {

    const descriptor = personLookupModule.descriptor;
    const descriptors = { resolve: () => descriptor };
    const w = await world({ descriptors });
    queuedEventOf(w, { seed: 1, descriptor, attempt: 2 });
    claimEventOf(w, 1);
    const base = {
      workflow: "person-lookup" as const,
      runId: uuidOf(1),
      traceId: traceOf(1),
      spanPath: `${traceOf(1)}/cross-verify#1`,
      parentSpanPath: traceOf(1),
    };
    const ts = (): string => w.clock.now().toISOString();
    w.writer.emit({ ...base, t: "span.started", kind: "task", attempt: 1, ts: ts(), name: "cross-verify" });
    w.clock.advanceWall(2_000);
    w.writer.emit({ ...base, t: "span.ended", kind: "task", attempt: 1, ts: ts(), outcome: "cancelled" });
    const earlier = { ...base, spanPath: `${traceOf(1)}/crm-dates#1`, kind: "task" as const, attempt: 1, ts: ts() };
    w.writer.emit({ ...earlier, t: "span.started", name: "crm-dates" });
    w.writer.emit({ ...earlier, t: "span.ended", outcome: "done" });
    w.clock.advanceWall(10_000);
    w.writer.emit({ ...base, t: "span.started", kind: "task", attempt: 2, ts: ts(), name: "cross-verify" });
    w.clock.advanceWall(3_000);
    w.writer.emit({ ...base, t: "span.ended", kind: "task", attempt: 2, ts: ts(), outcome: "done" });

    const row = w.projection.buildDashboardDayWire(DAY).queueSurfaces
      .find((surface) => surface.runId === uuidOf(1));
    assert.ok(row);
    const step = row.pipeline.find((entry) => entry.id === "cross-verify");
    assert.equal(step?.state, "active");
    assert.equal(row.pipeline.find(entry => entry.id === "crm-dates")?.state, "pending");

    const detail = buildRunDetail({ runReader: w.runReader, stateRoot: w.stateRoot, timeline: w.timeline, projection: w.projection, authority: w.authority, descriptors }, uuidOf(1));
    const crossVerify = detail.timeline.events.filter((event) => event.label === "cross-verify");
    assert.equal(crossVerify.length, 2);
    assert.equal(new Set(detail.timeline.events.map((event) => event.noteId)).size, detail.timeline.events.length);
    assert.deepEqual(crossVerify.map((event) => event.state), ["cancelled", "done"]);
    assert.deepEqual(crossVerify.map(event => [event.native?.attempt, event.durationMs]), [
      [1, { state: "present", ms: 2_000 }], [2, { state: "present", ms: 3_000 }],
    ]);
    assert.equal(detail.timeline.steps?.find(entry => entry.key === "crm-dates")?.state, "pending");
    assert.ok(detail.timeline.events.some(event => event.native?.nodeId === "crm-dates" && event.state === "done"));
  });

  it("folds another SQLite connection's task spans — the run enqueued after boot gets its timeline", async () => {

    const w = await world();
    const unpublished = { ...w, writer: createTimelineEmitter({ repository: w.timeline, clock: w.clock, pid: 4242 }) };
    queuedEventOf(unpublished, { seed: 1 });
    claimEventOf(unpublished, 1);
    const base = {
      workflow: "person-lookup", pid: 777, runId: uuidOf(1), attempt: 1,
      traceId: traceOf(1), spanPath: `${traceOf(1)}/searching#1`, parentSpanPath: traceOf(1),
    };
    appendOther(w, { ...base, t: "span.started", kind: "task", ts: w.clock.now().toISOString(), name: "searching" });
    appendOther(w, { ...base, t: "span.ended", kind: "task", ts: w.clock.now().toISOString(), outcome: "done" });

    const publications: string[] = [];
    const generation = w.database.getMeta().authorityGeneration;
    assert.deepEqual(w.changes, []);
    w.projection.onChange(change => w.database.withAuthorityTransaction(() => { publications.push(change.kind); }));
    w.projection.ingestFromTimeline();

    assert.deepEqual(publications, ["runs"]);
    assert.equal(w.database.getMeta().authorityGeneration, generation);
    assert.equal(w.projection.health().state, "live");
    const fold = w.projection.runFold(uuidOf(1));
    assert.equal(fold?.taskSpans.length, 1);
    assert.equal(fold?.taskSpans[0].outcome, "done");
    const detail = buildRunDetail({ runReader: w.runReader, stateRoot: w.stateRoot, timeline: w.timeline, projection: w.projection, authority: w.authority, descriptors: { resolve: () => undefined } }, uuidOf(1));
    assert.equal(detail.timeline.events.length > 0, true);
  });
});

async function seedChecklistPhase(phase: "running" | "failed" | "done", replay = false) {
  const descriptor = personLookupModule.descriptor;
  const descriptors = { resolve: () => descriptor };
  const w = await world({ descriptors });
  const runId = uuidOf(1), endedAt = w.clock.now().toISOString();
  queuedEventOf(w, { seed: 1, descriptor, attempt: replay ? 2 : 1 });
  claimEventOf(w, 1);
  w.authority.put(runRecordOf({ seed: 1, descriptor, attempt: replay ? 2 : 1, version: 2, claimGeneration: 1, lifecycle: { state: "running", ...CLAIM } }));
  taskEventsOf(w, 1, "searching", "done");
  taskEventsOf(w, 1, "matching", { outcome: "skipped", notRunReason: "branch-not-selected" });
  taskEventsOf(w, 1, "cross-verify", phase === "running" ? undefined : phase);
  if (phase === "done") {
    const crossCheck = projectRunTimeline(descriptor).find(step => step.key === "cross-verify");
    assert.ok(crossCheck);
    for (const node of crossCheck.nodes) if (node.id !== "cross-verify") {
      taskEventsOf(w, 1, node.id, { outcome: "skipped", notRunReason: "condition-false" });
    }
    if (!replay) checkpointOf(w, { nodeId: "crm-dates", runSeed: 2, attempt: 4, claimGeneration: 2,
      descriptor: { descriptorVersion: PositiveIntSchema.parse(descriptor.version), contractFingerprint: descriptor.contractFingerprint } });
  }
  if (replay) replayCheckpointOf(w, "crm-dates");
  if (phase !== "running") {
    const terminal = runRecordOf({ seed: 1, descriptor, attempt: replay ? 2 : 1, version: 3, lifecycle: {
      state: "terminal", endedAt, outcome: phase,
      ...(phase === "failed" ? { failureId: uuidOf(99) } : {}),
    } });
    w.authority.put(replay ? withReplayDependency(w, terminal) : terminal);
  }
  return { w, descriptors, runId, endedAt };
}

function withReplayDependency(w: Awaited<ReturnType<typeof world>>, run: ReturnType<typeof runRecordOf>) {
  const { envelope, completion } = run;
  const stored = w.authority.latestCheckpoint("person-lookup", uuidOf(5001), "crm-dates");
  assert.ok(stored && completion?.kind === "done");
  const dependencies = [{ state: "resolved" as const, nodeId: stored.nodeId,
    checkpoint: { runId: stored.runId, workflowId: stored.workflowId, itemId: stored.itemId, attempt: stored.attempt, claimGeneration: stored.claimGeneration },
    descriptorVersion: stored.descriptorVersion, contractFingerprint: stored.contractFingerprint, implFingerprint: stored.implFingerprint,
    outputSchemaHash: stored.output.schemaHash, outputDigest: deriveCheckpointOutputDigest(stored.output), provenanceDigest: deriveCheckpointProvenanceDigest(stored.provenance) }];
  const result = { schemaHash: stored.output.schemaHash, value: {} };
  const record = RunResultRecordSchema.parse({ runId: envelope.runId, workflowId: envelope.workflow, attempt: envelope.attempt,
    descriptorVersion: envelope.descriptorVersion, contractFingerprint: envelope.contractFingerprint, configFingerprint: envelope.configFingerprint,
    configSnapshotId: envelope.configSnapshotId, resultSchemaHash: result.schemaHash, result, resultDigest: deriveRunResultDigest(result),
    dependencies, dependencyDigest: deriveTerminalDependencyDigest(dependencies), createdAt: completion.authorizedAt });
  w.authority.results.set(envelope.runId, record);
  return RunRecordSchema.parse({ ...run, completion: { ...completion, resultDigest: record.resultDigest } });
}

function assertFailedSubsteps(rendered: ReturnType<typeof projectRunLogs>, phase: string) {
  if (phase === "failed") assert.equal(rendered.timeline.find(stage => stage.id === "cross-verify")?.substeps.at(-1)?.statusLabel, "Not reached");
}

describe("settled run presentation retains skip reasons and measured timing", () => {
  it("serves a conditionally-skipped node and its reason without treating it as cancelled", async () => {
    const w = await world();
    seedExitRunShape(w);

    const detail = buildRunDetail(
      { runReader: w.runReader, stateRoot: w.stateRoot, timeline: w.timeline, projection: w.projection, authority: w.authority, descriptors: { resolve: () => undefined } },
      uuidOf(1),
    );
    const skipped = detail.timeline.events.find(event => event.label === "crm-dates");
    assert.equal(skipped?.state, "skipped");
    assert.deepEqual(skipped?.notRun, { state: "present", reason: "condition-false" });

    assert.deepEqual(detail.timeline.events.filter((event) => event.state === "cancelled"), []);
    for (const event of detail.timeline.events.filter((event) => event.state !== "skipped")) {
      assert.equal(event.notRun.state, "absent");
    }
  });

  it.each([
    { phase: "running", crm: "active", dates: "pending", replay: false },
    { phase: "running", crm: "active", dates: "replayed", replay: true },
    { phase: "failed", crm: "failed", dates: "pending", replay: false },
    { phase: "done", crm: "done", dates: "pending", replay: false },
    { phase: "done", crm: "done", dates: "replayed", replay: true },
  ] as const)("keeps skips, $phase work, and replay evidence aligned in Queue and Logs (authenticated=$replay)", async ({ phase, crm, dates, replay }) => {
    const { w, descriptors, runId, endedAt } = await seedChecklistPhase(phase, replay);
    const detail = buildRunDetail({ runReader: w.runReader, stateRoot: w.stateRoot, timeline: w.timeline,
      projection: w.projection, authority: w.authority, descriptors }, runId);
    const pipeline = w.projection.queueSurface(runId)?.pipeline;
    const { steps } = detail.timeline;
    assert.ok(steps);
    const byKey = (key: string) => steps.find(step => step.key === key);
    const crossVerify = byKey("cross-verify");
    const crmDates = byKey("crm-dates");
    assert.ok(crossVerify && crmDates);
    assert.equal(crossVerify.state, crm);
    assert.equal(pipeline?.find(step => step.id === "cross-verify")?.state, crm);
    assert.equal(crmDates.state, dates);
    assert.equal(pipeline?.find(step => step.id === "crm-dates")?.state, dates === "replayed" ? "done" : dates);
    assert.deepEqual(crmDates.members[0]?.replayedFrom, replay ? { attempt: 1, claimGeneration: 2 } : undefined);
    assert.deepEqual(detail.timeline.events.find(event => event.native?.nodeId === "matching")?.notRun,
      { state: "present", reason: "branch-not-selected" });
    assert.equal(detail.timeline.events.some(event => event.native?.nodeId === "crm-dates"), false);
    const rendered = projectRunLogs({ detail, logs: { runId: detail.runId, rows: [], notes: [], nextCursor: { state: "absent", reason: "end-of-page" } },
      sections: [], unavailableEvidence: [] }, { artifactUrl: () => "unused" });
    assert.equal(rendered.timeline.find(stage => stage.id === "crm-dates")?.statusLabel, phase === "failed" ? "Not reached" : undefined);
    assertFailedSubsteps(rendered, phase);
    if (phase === "running" && !replay) assert.deepEqual(await assistantLogsOf(() => detail, runId)(), { total: 3, steps: [
      { at: endedAt, label: "searching", stepLabel: "Search for person", state: "done", skipped: null },
      { at: endedAt, label: "matching", stepLabel: "Search for person", state: "skipped", skipped: "branch-not-selected" },
      { at: endedAt, label: "cross-verify", stepLabel: "Cross-check identity", state: "active", skipped: null },
    ] });
  });

  it("shows one step in progress in Logs once a later step has started", async () => {
    const { w, descriptors, runId } = await seedChecklistPhase("running");
    const detail = buildRunDetail({ runReader: w.runReader, stateRoot: w.stateRoot, timeline: w.timeline,
      projection: w.projection, authority: w.authority, descriptors }, runId);
    assert.deepEqual(detail.timeline.steps?.filter(step => step.state === "active").map(step => step.key), ["searching", "cross-verify"]);
    const { timeline } = projectRunLogs({ detail, logs: { runId: detail.runId, rows: [], notes: [], nextCursor: { state: "absent", reason: "end-of-page" } },
      sections: [], unavailableEvidence: [] }, { artifactUrl: () => "unused" });
    assert.deepEqual(timeline.filter(stage => stage.state === "active").map(stage => stage.id), ["cross-verify"]);
    const searching = timeline.find(stage => stage.id === "searching");
    assert.ok(searching);
    assert.equal(searching.statusLabel, "Partly recorded");
    const shown = new Map(searching.substeps.map(step => [step.id, step.statusLabel ?? step.state]));
    assert.deepEqual(["searching", "matching", "search-identity"].map(id => shown.get(id)), ["completed", "skipped", "Not recorded"]);
  });

  it("shows only UCPath in progress after Separations passes an approval without a record", async () => {
    const descriptors = { resolve: () => separationsDescriptor };
    const w = await world({ descriptors });
    const run = { seed: 1, workflow: separationsDescriptor.id, descriptor: separationsDescriptor };
    queuedEventOf(w, run);
    claimEventOf(w, 1);
    w.authority.put(runRecordOf({ ...run, version: 2, claimGeneration: 1, lifecycle: { state: "running", ...CLAIM } }));
    const recorded = projectRunTimeline(separationsDescriptor).flatMap(step => step.nodes.map(node => node.id))
      .filter(id => id !== "identity-approval" && referenceComparisonForGate(id) === undefined);
    for (const id of recorded.slice(0, recorded.indexOf("file-termination"))) taskEventsOf(w, 1, id, "done");
    taskEventsOf(w, 1, "file-termination");
    const detail = buildRunDetail({ runReader: w.runReader, stateRoot: w.stateRoot, timeline: w.timeline,
      projection: w.projection, authority: w.authority, descriptors }, uuidOf(1));
    assert.deepEqual(detail.timeline.steps?.map(step => step.state), ["done", "done", "done", "active", "done", "active", "pending"]);
    const { timeline } = projectRunLogs({ detail, logs: { runId: detail.runId, rows: [], notes: [], nextCursor: { state: "absent", reason: "end-of-page" } },
      sections: [], unavailableEvidence: [] }, { artifactUrl: () => "unused" });
    assert.deepEqual(timeline.filter(stage => stage.state === "active").map(stage => stage.label), ["UCPath transaction"]);
    const shown = (stages: typeof timeline) => stages.map(({ id, label, state, statusLabel, system, stepId, substeps }) => ({
      id, label, state, statusLabel, system, linked: stepId !== undefined,
      substeps: substeps.map(step => ({ id: step.id, label: step.label, state: step.state, statusLabel: step.statusLabel })),
    }));
    assert.deepEqual(shown(timeline), shown(passedApprovalTimeline));
  });

  it("keeps a skipped span whose reason was never recorded explicitly reasonless", async () => {
    const descriptor = personLookupModule.descriptor;
    const descriptors = { resolve: () => descriptor };
    const w = await world({ descriptors });
    queuedEventOf(w, { seed: 1, descriptor });
    claimEventOf(w, 1);
    taskEventsOf(w, 1, "crm-dates", "skipped");
    taskEventsOf(w, 1, "matching", { outcome: "skipped", notRunReason: "branch-not-selected" });
    taskEventsOf(w, 1, "cross-verify", "cancelled");

    const detail = buildRunDetail(
      { runReader: w.runReader, stateRoot: w.stateRoot, timeline: w.timeline, projection: w.projection, authority: w.authority, descriptors },
      uuidOf(1),
    );
    const crmDates = detail.timeline.events.find((event) => event.label === "crm-dates");
    assert.ok(crmDates);
    assert.equal(crmDates.state, "skipped");
    assert.equal(crmDates.notRun.state, "absent");
    assert.match(
      crmDates.notRun.state === "absent" ? crmDates.notRun.reason : "",
      /recorded no reason/,
    );
    const matching = detail.timeline.events.find(event => event.label === "matching");
    assert.equal(matching?.state, "skipped");
    assert.deepEqual(matching?.notRun, { state: "present", reason: "branch-not-selected" });
    const cancelled = detail.timeline.events.find(event => event.label === "cross-verify");
    assert.equal(cancelled?.state, "cancelled");
    assert.equal(cancelled?.notRun.state, "absent");
    const members = detail.timeline.steps?.flatMap(step => step.members);
    const memberOf = (id: string) => members?.find(member => member.nodeId === id);
    assert.deepEqual(["crm-dates", "matching", "cross-verify"].map(id => [memberOf(id)?.state, memberOf(id)?.notRunReason]), [
      ["skipped", undefined], ["skipped", "branch-not-selected"], ["cancelled", undefined],
    ]);
  });

  it("keeps the Queue readable when a retained replay result belongs to a different run", async () => {
    const { w, descriptors, runId } = await seedChecklistPhase("done", true);
    queuedEventOf(w, { seed: 3 });
    const result = w.authority.results.get(runId);
    assert.ok(result);
    const reads = vi.spyOn(w.authority, "readRunResult");
    w.authority.results.set(runId, RunResultRecordSchema.parse({ ...result, runId: uuidOf(3) }));
    const rows = w.projection.buildDashboardDayWire(DAY).queueSurfaces;
    assert.equal(rows.find(row => row.runId === uuidOf(3))?.status, "queued");
    const affected = rows.find(row => row.runId === runId);
    assert.equal(affected?.status, "done");
    assert.deepEqual(affected?.pipeline, []);
    assert.deepEqual(affected?.warnings, { state: "present", count: 1, first: "Checklist replay evidence is invalid" });
    const detail = () => buildRunDetail({ runReader: w.runReader, stateRoot: w.stateRoot, timeline: w.timeline,
      projection: w.projection, authority: w.authority, descriptors }, runId);
    assert.throws(detail, /run-replay-result-identity-mismatch/u);
    w.authority.results.delete(runId);
    reads.mockClear();
    assert.equal(w.projection.queueSurface(runId)?.pipeline.find(step => step.id === "crm-dates")?.state, "done");
    assert.deepEqual(reads.mock.calls, [[runId]]);
    assert.equal(detail().timeline.steps?.find(step => step.key === "crm-dates")?.state, "replayed");
    w.authority.checkpoints.clear();
    assert.equal(w.projection.queueSurface(runId)?.pipeline.find(step => step.id === "crm-dates")?.state, "pending");
    assert.equal(detail().timeline.steps?.find(step => step.key === "crm-dates")?.state, "pending");
  });

  it("credits a running Retry from one checkpoint list and one replay-event read per unspanned node", async () => {
    const { w, descriptors, runId } = await seedChecklistPhase("running", true);
    const descriptor = descriptors.resolve();
    assert.ok(descriptor);
    const spanned = new Set(["searching", "matching", "cross-verify"]);
    const expected = projectRunTimeline(descriptor).flatMap(category => category.nodes).filter(node =>
      !spanned.has(node.id) && referenceComparisonForGate(node.id) === undefined);
    const checkpoints = vi.spyOn(w.authority, "listCheckpoints");
    const events = vi.spyOn(w.authority, "readReplayEvent");
    const results = vi.spyOn(w.authority, "readRunResult");
    const pipeline = w.projection.queueSurface(runId)?.pipeline;
    assert.equal(pipeline?.find(step => step.id === "crm-dates")?.state, "done");
    assert.deepEqual(checkpoints.mock.calls, [["person-lookup", uuidOf(5001), runId]]);
    assert.equal(results.mock.calls.length, 0);
    assert.ok(expected.some(node => node.id === "crm-dates"));
    assert.deepEqual(events.mock.calls.map(([id]) => id).sort(), expected.map(({ id: nodeId }) =>
      lifecycleCommandId("timeline-checkpoint-replayed", { runId, nodeId, claimGeneration: 1 })).sort());
    assert.equal(events.mock.calls.every(([, id]) => id === runId), true);
    assert.equal(events.mock.calls.some(([eventId]) => eventId === lifecycleCommandId("timeline-checkpoint-replayed",
      { runId, nodeId: "crm-dates", claimGeneration: 1 })), true);
  });

  it("reads each done row retained result once across a day of done runs", async () => {
    const descriptor = personLookupModule.descriptor;
    const w = await world({ descriptors: { resolve: () => descriptor } });
    const seeds = [1, 2, 3, 4, 5, 6, 7, 8];
    const endedAt = w.clock.now().toISOString();
    for (const seed of seeds) {
      queuedEventOf(w, { seed, descriptor });
      w.authority.put(runRecordOf({ seed, descriptor, version: 3, lifecycle: { state: "terminal", outcome: "done", endedAt } }));
    }
    const reads = vi.spyOn(w.authority, "readRunResult");
    const rows = w.projection.buildDashboardDayWire(DAY).queueSurfaces;
    assert.equal(rows.filter(row => seeds.some(seed => row.runId === uuidOf(seed))).length, seeds.length);
    assert.equal(reads.mock.calls.length, seeds.length);
    assert.deepEqual(reads.mock.calls.map(([id]) => id).sort(), seeds.map(uuidOf).sort());
  });

  async function cancelledLookupTimeline(cancelledNode: "cross-verify" | "crm-identity") {
    const descriptor = personLookupModule.descriptor;
    const descriptors = { resolve: () => descriptor };
    const w = await world({ descriptors });
    queuedEventOf(w, { seed: 1, descriptor });
    claimEventOf(w, 1);
    taskEventsOf(w, 1, "searching", "done");
    if (cancelledNode === "crm-identity") taskEventsOf(w, 1, "cross-verify");
    taskEventsOf(w, 1, cancelledNode, "cancelled");
    const endedAt = w.clock.now().toISOString();
    w.authority.put(runRecordOf({ seed: 1, descriptor, version: 3, claimGeneration: 1,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt } }));

    const { timeline } = buildRunDetail({ runReader: w.runReader, stateRoot: w.stateRoot, timeline: w.timeline,
      projection: w.projection, authority: w.authority, descriptors }, uuidOf(1));
    return timeline;
  }

  it("keeps an incomplete search pending when cross-verification records cancellation", async () => {
    const timeline = await cancelledLookupTimeline("cross-verify");
    const search = timeline.steps?.find(step => step.key === "searching");
    assert.ok(search);
    assert.equal(search.state, "pending");
    assert.equal(search.members.find(member => member.nodeId === "searching")?.state, "done");
    assert.equal(search.members.find(member => member.nodeId === "matching")?.state, "pending");
    assert.deepEqual(timeline.steps?.filter(step => step.state === "cancelled").map(step => step.key), ["cross-verify"]);
    assert.deepEqual(timeline.events.map(event => [event.native?.nodeId, event.state]),
      [["searching", "done"], ["cross-verify", "cancelled"]]);
  });

  it("keeps Search pending when active cross-verification contains a cancelled identity check", async () => {
    const timeline = await cancelledLookupTimeline("crm-identity");
    assert.equal(timeline.steps?.find(step => step.key === "searching")?.state, "pending");
    const cross = timeline.steps?.find(step => step.key === "cross-verify");
    assert.ok(cross);
    assert.equal(cross.state, "active");
    assert.equal(cross.members.find(member => member.nodeId === "cross-verify")?.state, "active");
    assert.equal(cross.members.find(member => member.nodeId === "crm-identity")?.state, "cancelled");
    assert.deepEqual(timeline.steps?.filter(step => step.state === "cancelled"), []);
    assert.deepEqual(timeline.events.map(event => [event.native?.nodeId, event.state]),
      [["searching", "done"], ["cross-verify", "active"], ["crm-identity", "cancelled"]]);
  });

  it("shows cancellation and leaves later work pending when a prior run has a checkpoint", async () => {
    const descriptor = personLookupModule.descriptor;
    const descriptors = { resolve: () => descriptor };
    const w = await world({ descriptors });
    queuedEventOf(w, { seed: 1, descriptor, attempt: 2 });
    const runId = uuidOf(1), endedAt = w.clock.now().toISOString();
    checkpointOf(w, { nodeId: "crm-dates", runSeed: 2, attempt: 1,
      descriptor: { descriptorVersion: PositiveIntSchema.parse(descriptor.version), contractFingerprint: descriptor.contractFingerprint } });
    w.authority.put(runRecordOf({ seed: 1, descriptor, attempt: 2, version: 2, lifecycle: { state: "terminal", outcome: "cancelled", endedAt } }));
    const reads = vi.spyOn(w.authority, "readRunResult");
    const row = w.projection.queueSurface(runId);
    assert.equal(row?.status, "cancelled");
    assert.equal(row.pipeline.find(step => step.id === "crm-dates")?.state, "pending");
    const detail = buildRunDetail({ runReader: w.runReader, stateRoot: w.stateRoot, timeline: w.timeline,
      projection: w.projection, authority: w.authority, descriptors }, runId);
    assert.equal(detail.timeline.steps?.[0]?.state, "cancelled");
    assert.equal(detail.timeline.steps?.find(step => step.key === "crm-dates")?.state, "pending");
    assert.deepEqual(detail.cancellation, { title: "Run cancelled", at: endedAt, requestedBy: "unavailable", outcome: "This run was cancelled." });
    assert.deepEqual(reads.mock.calls, []);
  });
});
