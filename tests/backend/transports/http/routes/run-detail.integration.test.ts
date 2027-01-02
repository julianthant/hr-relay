import { disposeHttpRouteHarness, harness, json } from "../../../../support/helpers/backend/http-route-harness.js";
import { createRunExecutorTestWorld } from "../../../../support/helpers/backend/run-executor-world.js";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { Server } from "node:http";
import { afterEach, describe, it, vi } from "vitest";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import * as writeSafety from "../../../../../src/backend/app/composition/dashboard/write-safety.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import * as runDetails from "../../../../../src/backend/runs/queries/run-detail.js";
import * as captures from "../../../../../src/backend/runs/queries/run-captures.js";
import * as streams from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { createNoteTimelineWriter } from "../../../../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { openTimelineLogReader } from "../../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { CatalogedError } from "../../../../../src/models/failures/cataloged-error.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import * as modelBodies from "../../../../../src/backend/runs/queries/run-detail/model-bodies.js";
import { ItemAttemptHistoryResponseSchema } from "../../../../../src/models/dashboard/item-attempt-history.js";
import { DashboardDayWireSchema } from "../../../../../src/models/dashboard/projection.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema, RunLogSearchResponseSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { RunPanelBatchSchema } from "../../../../../src/models/dashboard/run-panel-batch.js";
import { CrossDateSearchPageSchema } from "../../../../../src/models/dashboard/search.js";
import { ActivityPopulationSelectionSchema } from "../../../../../src/models/dashboard/activity.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { CrmReadHireData } from "../../../../../src/models/systems/crm/read-hire-data.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { ONBOARDING_INPUT_EXAMPLE } from "../../../../../src/models/workflows/onboarding/input.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { NOW, UUID_5 } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { admitFixtureSlot, testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { releaseAdmissionFixtures } from "../../../../support/helpers/admission-fixture.js";
import { createDashboardPortTestWorld } from "../../../../support/helpers/backend/dashboard-port-world.js";
import { failureRecordOf, runRecordOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { onboardingModule, personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";
import { AuthorityDatabase as SyntheticAuthorityDatabase } from "../../../../support/helpers/synthetic-storage-admission.js";
import { measureRunDetailReads } from "../../../../../scripts/bench/run-detail-lane.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";

const {executorHarness, actionBindingCompiled, actionBindingQueuedRun, cleanup } = createRunExecutorTestWorld();

afterEach(cleanup);

const dashboard = createDashboardPortTestWorld(() => vi.restoreAllMocks(), releaseAdmissionFixtures);
afterEach(dashboard.cleanup);

it("serves run routes and the stream panel through the composed read model and navigation lane", async () => {
  const { readRunDetail, readRunSection, readRunSectionBody } = runDetails;
  const composed: runDetails.RunDetailQueryDeps[] = [];
  const holdFirstBatch = Promise.withResolvers<void>();
  const releaseFirstBatch = Promise.withResolvers<void>();
  let batchReads = 0;
  const open = modelBodies.openRunBodies;
  const modelOpen = vi.spyOn(modelBodies, "openRunBodies").mockImplementation(async (...args) => {
    if (args[1].kind === "panels") {
      if (++batchReads === 1) {
        holdFirstBatch.resolve();
        await releaseFirstBatch.promise;
      } else releaseFirstBatch.resolve();
    }
    return open(...args);
  });
  const compose = writeSafety.composeWriteSafety;
  vi.spyOn(writeSafety, "composeWriteSafety").mockImplementation(input => {
    assert.ok(input.readLanes?.model);
    const deps = compose(input);
    composed.push(deps.runDetailDeps);
    return deps;
  });
  const inPanel = new AsyncLocalStorage<boolean>();
  const inBackgroundFold = new AsyncLocalStorage<boolean>();
  let probePanel: (() => void) | undefined;
  let createColdHub: (() => streams.DashboardStreamHub) | undefined;
  const createHub = streams.createDashboardStreamHub;
  vi.spyOn(streams, "createDashboardStreamHub").mockImplementation(deps => {
    const panels = deps.runPanels;
    assert.ok(panels);
    const runPanels: streams.DashboardStreamRunPanels = { describeRefusal: panels.describeRefusal,
      read: (id, signal) => inPanel.run(true, () => {
        if (inBackgroundFold.getStore() === true) probePanel?.();
        return panels.read(id, signal);
      }) };
    createColdHub = () => createHub({ projection: deps.projection, backfillGaps: deps.backfillGaps, runPanels });
    return createHub({ ...deps, runPanels: { ...panels, ...runPanels } });
  });
  const clock = manualClock(new Date(NOW));
  const profile = await dashboard.createProfileFixture(clock);
  const runtime = await dashboard.composeDashboardRuntime({
    ...profile.dashboardInput, lifetimeLock: profile.lifetime, repoRoot: profile.workspace,
    isolation: rebuildRuntimeIsolation, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
  });
  dashboard.cleanups.push(() => runtime.stop());
  const { runtime: owner, token } = profile.dashboardInput.profile;
  const { database, admission } = owner.storage.selectedContext(token);
  assert.equal(composed.length, 1);
  const [detailDeps] = composed;
  const config = database.authority.runtimeConfig.get();
  assert.ok(config);
  const seed = RunRecordSchema.parse(personLookupQueuedRun());
  const run = RunRecordSchema.parse({
    ...seed,
    envelope: { ...seed.envelope, configFingerprint: config.configFingerprint, configSnapshotId: config.configSnapshotId },
    input: { ...seed.input, workbookReferences: [] },
  });
  database.withAuthorityTransaction(({ runs, runStateFacts }) => {
    runs.enqueue(run);
    runStateFacts.admit(run.envelope.runId, { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Fixture run", subtitle: null });
  });
  const { runId, workflow, traceId, attempt } = run.envelope;
  const origin = `http://127.0.0.1:${String(runtime.port)}`;
  const path = `${origin}/api/v1/runs/${runId}`;
  const get = async (suffix: string, runPath = path) => {
    const response = await fetch(runPath + suffix);
    const body = await response.text();
    assert.equal(response.status, 200, `${suffix}: ${body}`);
    return body;
  };
  const timeline = createTimelineEmitter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
  const firstNode = personLookupDescriptor.timeline?.[0]?.nodes[0];
  assert.ok(firstNode);
  timeline.emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Fixture run" }));
  for (let index = 1; index <= 12; index++) {
    const span = { kind: "task" as const, workflow, runId, traceId, attempt, ts: NOW, spanPath: `${traceId}/${firstNode.id}#1.${String(index)}` };
    timeline.emit({ ...span, t: "span.started", parentSpanPath: traceId, name: "Fixture step" });
    timeline.emit({ ...span, t: "span.ended", outcome: "done" });
  }
  assert.equal(RunDetailWireSchema.parse(JSON.parse(await get(""))).timeline.events.length, 12);

  const { descriptor } = onboardingModule;
  const { email, mode, roster } = ONBOARDING_INPUT_EXAMPLE;
  const notes = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
  const refusalCopy = new Map<string, string>();
  let stepLabels: readonly string[] | undefined;
  const assertProtectedRun = async (index: number, lastName: string) => {
    const canarySeed = 62 + index;
    const firstName = "Saffrin";
    const { fields, recordUrl, department, recruitmentNumber } = CrmReadHireData.example;
    const facts = { ...fields, firstName, lastName, city: lastName, recordUrl, department, recruitmentNumber, personalEmail: email,
      workEmail: null, middleName: null, ssn: null, addressLine2: null, phone: null };
    const onboardingSeed = runRecordOf({ seed: canarySeed, workflow: descriptor.id, descriptor, dryRun: true, enqueuedAt: NOW });
    const canary = RunRecordSchema.parse({
      ...onboardingSeed,
      envelope: { ...onboardingSeed.envelope, configFingerprint: config.configFingerprint, configSnapshotId: config.configSnapshotId,
        stepOmissions: [{ step: "crm-data", facts }],
      },
      input: { raw: { email, mode }, ingressSchemaHash: deriveSchemaHash(descriptor.input, "input"), parsed: {
        schemaHash: deriveSchemaHash(descriptor.canonicalInput, "output"),
        value: { ...ONBOARDING_INPUT_EXAMPLE, roster: { ...roster, row: { ...roster.row,
          references: { ...roster.row.references, legalName: `${firstName} ${lastName}` },
        } } },
        protectedBindings: [{ kind: "test-data-local", name: "onboardingCanaryRosterRow", inputPath: "email", sourceId: randomUUID() }],
      } },
    });
    database.withAuthorityTransaction(({ runs, runStateFacts }) => {
      assert.equal(runs.enqueue(canary).state, "inserted");
      runStateFacts.admit(canary.envelope.runId, { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Protected test subject", subtitle: null });
      timeline.emit(runQueuedSpanEvent({ run: canary, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Protected test subject" }));
    });
    const canaryPath = `${origin}/api/v1/runs/${canary.envelope.runId}`;
    const canaryBody = await get("", canaryPath);
    const assertTypedValues = () => {
      const canaryDetail = RunDetailWireSchema.parse(JSON.parse(canaryBody));
      const typedFields = canaryDetail.timeline.steps?.find(step => step.key === "crm-data")?.typedValues?.fields;
      assert.ok(typedFields);
      assert.deepEqual(typedFields.filter(field => field.key === "firstName" || field.key === "lastName"), [
        { key: "firstName", label: "First name", withheld: true, mark: "Typed by hand" },
        { key: "lastName", label: "Last name", withheld: true, mark: "Typed by hand" },
      ]);
      assert.deepEqual(typedFields.find(field => field.key === "city"),
        { key: "city", label: "City", value: facts.city, mark: "Typed by hand" });
      assert.doesNotMatch(canaryBody, /saffrin/iu);
      const uses = canaryDetail.timeline.steps?.find(step => step.key === "ucpath-search")?.usesTyped;
      assert.ok(uses);
      assert.ok(uses.labels.includes("First name"));
      assert.equal(uses.line, `Uses values typed by hand: ${uses.labels.join(", ")}`);
      const servedLabels = canaryDetail.timeline.steps?.map(step => step.label);
      assert.ok(servedLabels);
      stepLabels ??= servedLabels;
      assert.deepEqual(servedLabels, stepLabels);
    };
    assertTypedValues();

    const authored = "Run this step by hand. Search the logs on this page.";
    const address = { runId: canary.envelope.runId, traceId: canary.envelope.traceId, spanPath: canary.envelope.traceId, attempt: canary.envelope.attempt };
    notes.emitRunLog({ workflow: descriptor.id,
      address, level: "step", message: authored, fields: { lastName } }, canary);
    notes.emitRunLog({ workflow: descriptor.id, address, level: "step", message: "Run" }, canary);
    const canaryLogs = RunDetailSectionResponseSchema.parse(JSON.parse(await get("/logs", canaryPath)));
    assert.ok(canaryLogs.section === "logs");
    assert.deepEqual(canaryLogs.payload.nextCursor, { state: "absent", reason: "end-of-page" });
    assert.deepEqual(canaryLogs.payload.notes.map(({ message, fields }) => ({ message, fields })),
      [{ message: authored, fields: [{ key: "lastName", kind: "text", value: "Protected test subject" }] }, { message: "Run", fields: undefined }]);
    if (index === 0) {
      const url = `${origin}/api/v1/runs/panels?ids=`;
      const init = { headers: { "x-relay-tab": randomUUID() } };
      const first = fetch(`${url}${runId},${canary.envelope.runId}`, init);
      const received = await Promise.race([holdFirstBatch.promise.then(() => true), first.then(() => false)]);
      assert.ok(received, "one batch reaches the model");
      const latest = await fetch(`${url}${canary.envelope.runId},${runId}`, init);
      assert.equal(latest.status, 200);
      const body = await latest.text();
      const panels = RunPanelBatchSchema.parse(JSON.parse(body));
      assert.deepEqual(panels.map(panel => panel.detail.runId), [canary.envelope.runId, runId]);
      const [panel] = panels;
      assert.deepEqual(panel.logs.rows, canaryLogs.payload.rows);
      assert.deepEqual(panel.logs.rows.flatMap(row => row.kind === "note" ? [row.note] : []), canaryLogs.payload.notes);
      assert.equal(body.split(authored).length - 1, 1);
      assert.equal(Object.hasOwn(panel.logs, "notes"), false);
      assert.equal(RunPanelBatchSchema.safeParse([{ ...panel, logs: canaryLogs.payload }]).success, false);
      assert.doesNotMatch(body, /saffrin/iu);
      const superseded = await first;
      assert.equal(superseded.status, 409);
      assert.match(await superseded.text(), /READ_SUPERSEDED/u);
      assert.equal(batchReads, 2);
      for (const target of [path, url + runId]) {
        modelOpen.mockImplementationOnce((_model, request, facts, options) =>
          open(createReadModel(() => undefined).readModel, request, facts, { ...options, signal: AbortSignal.timeout(0) }));
        const unavailable = await fetch(target, init);
        assert.equal(unavailable.status, 503);
        assert.deepEqual(await unavailable.json(), { state: "error", code: "DASHBOARD_READ_MODEL_UNAVAILABLE",
          message: ERROR_CATALOG.DASHBOARD_READ_MODEL_UNAVAILABLE.text, retryable: true });
      }
      assert.equal(failureStatus(new Error("DASHBOARD_READ_MODEL_UNAVAILABLE")).body.code, "INTERNAL_FAILURE");
      const duplicate = await fetch(`${url}${runId},${runId}`, init);
      assert.equal(duplicate.status, 400);
      await duplicate.body?.cancel();
    }
    const logHits = RunLogSearchResponseSchema.parse(JSON.parse(await get("/log-search?q=search%20the%20logs", canaryPath)));
    assert.deepEqual(logHits.matchedNoteIds, [canaryLogs.payload.notes[0]?.noteId]);
    const noteLog = openTimelineLogReader(admission.stateRoot, admission.profileBinding, 500);
    const committed = (() => {
      try { return noteLog.page({ after: 0, limit: 500, runId: canary.envelope.runId }).filter(record => record.payload.kind === "note"); }
      finally { noteLog.close(); }
    })();
    assert.deepEqual(runDetails.readCommittedRunNotes(detailDeps, canary.envelope.runId, committed).map(({ message, fields }) => ({ message, fields })),
      canaryLogs.payload.notes.map(({ message, fields }) => ({ message, fields })));

    const assertCanarySections = async () => {
      const history = ItemAttemptHistoryResponseSchema.parse(JSON.parse(await get("/attempt-history", canaryPath)));
      assert.equal(history.state, "available");
      const context = RunDetailSectionResponseSchema.parse(JSON.parse(await get("/context-attempts", canaryPath)));
      assert.ok(context.section === "context-attempts");
      assert.deepEqual(context.payload.entries.map(entry => entry.label), ["current-attempt", "requeues", "enqueued-day"]);
      for (const section of ["context-data", "receipt", "failure"] as const) {
        const response = RunDetailSectionResponseSchema.parse(JSON.parse(await get(`/${section}`, canaryPath)));
        assert.equal(response.section, section);
        const body = JSON.stringify(response).replaceAll(canary.envelope.runId, "run-id");
        if (index === 0) refusalCopy.set(section, body);
        else assert.equal(body, refusalCopy.get(section), section);
      }
      for (const suffix of ["captures", "review", "parked-write", "identity-gate", "workbook-writes", "people", "context-evidence", `rerun-values?expectedVersion=${canary.version}`,
        `ocr/commands/${UUID_5}`, "ocr/pages/1?revision=1"]) {
        const response = await fetch(`${canaryPath}/${suffix}`);
        assert.ok(response.status >= 400 && response.status < 500, `${suffix}: ${response.status}`);
        const copy = (await response.text()).replaceAll(canary.envelope.runId, "run-id");
        if (index === 0) refusalCopy.set(suffix, copy);
        else assert.equal(copy, refusalCopy.get(suffix), suffix);
      }
    };
    await assertCanarySections();

    const search = CrossDateSearchPageSchema.parse(JSON.parse(await get(`/search?q=${canary.envelope.runId}&scope=run`, `${origin}/api/v1`)));
    assert.equal(search.results.find(row => row.runId === canary.envelope.runId)?.displayTitle, "Protected test subject");
    const day = searchPartitionDay(new Date(NOW));
    const queue = DashboardDayWireSchema.parse(JSON.parse(await get(`/dashboard?day=${day}`, `${origin}/api/v1`)));
    const queued = queue.queueSurfaces.find(row => row.runId === canary.envelope.runId);
    assert.ok(queued);
    assert.equal(queued.title, "Protected test subject");
    assert.deepEqual(queued.facts, { state: "absent", reason: "no finished step of this run has recorded a key fact" });
  };
  for (const [index, lastName] of ["Hand", "Page", "Run", "Step", "Logs", "Search"].entries()) {
    await assertProtectedRun(index, lastName);
  }
  for (let index = 0; index < 201; index++) {
    notes.emitRunLog({ workflow, address: { runId, traceId, attempt, spanPath: traceId },
      level: "step", message: `Recorded note ${String(index)}` }, run);
  }
  const ended = testRunService(database, clock).transition({ commandId: randomUUID(), runId, expectedVersion: run.version,
    lifecycle: { state: "terminal", outcome: "discarded", endedAt: NOW } });
  assert.equal(ended.state, "applied");

  const failedId = randomUUID();
  const queued = RunRecordSchema.parse({ ...run, envelope: { ...run.envelope, runId: failedId, itemId: failedId, traceId: "pl-170000-2223" } });
  database.authority.runs.enqueue(queued);
  const { workerId } = database.withAuthorityTransaction(repositories => admitFixtureSlot(repositories, workflow, 1, NOW));
  const claimed = database.authority.runs.claimNext({ workflow, workerId, now: NOW });
  assert.ok(claimed.state === "claimed" && claimed.run.envelope.runId === failedId);
  const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
  const clockFacts = { workerId, claimedAt: NOW, heartbeatAt: NOW };
  const validating = database.authority.runs.transition({ runId: failedId, expectedVersion: claimed.run.version, claim,
    lifecycle: { ...clockFacts, state: "validating" }, now: NOW });
  assert.equal(validating.state, "applied");
  const running = database.authority.runs.transition({ runId: failedId, expectedVersion: validating.run.version, claim,
    lifecycle: { ...clockFacts, state: "running", currentNodeId: "crm-dates" }, now: NOW });
  assert.equal(running.state, "applied");
  const failure = { ...failureRecordOf({ seed: 41, code: "CRM_UNAVAILABLE" }), runId: failedId, traceId: queued.envelope.traceId,
    nodeId: "crm-dates", taskId: "crm/read-onboarding-dates", occurredAt: NOW };
  database.runLifecycle.terminalizeFailure(personLookupDescriptor, { failure, authorization: {
    kind: "failed", runId: failedId, workflowId: workflow, attempt, claim, authorizedAt: NOW,
    descriptorVersion: queued.envelope.descriptorVersion, contractFingerprint: queued.envelope.contractFingerprint,
    expectedVersion: running.run.version, failureId: failure.failureId,
  } });
  assert.equal(database.authority.evidenceReceipts.findByRun(runId), undefined);
  const inReceipt = new AsyncLocalStorage<boolean>();
  const sectionRead = vi.spyOn(runDetails, "readRunSectionBody").mockImplementation((...args) =>
    inReceipt.run(true, () => readRunSectionBody(...args)));
  const transact = database.withAuthorityTransaction.bind(database);
  let receiptTransactions = 0;
  const derive = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(work => {
    if (inReceipt.getStore() === true) receiptTransactions++;
    return transact(work);
  });
  const receipt = await get("/receipt");
  assert.equal(receiptTransactions, 1);
  derive.mockRestore();
  sectionRead.mockRestore();
  const storedReceipt = database.authority.evidenceReceipts.findByRun(runId);
  assert.ok(storedReceipt);
  const itemHistory = detailDeps.itemAttemptHistory;
  assert.ok(itemHistory);
  const logHead = openTimelineLogReader(admission.stateRoot, admission.profileBinding, 500);
  try {
    await vi.waitFor(() => { assert.equal(detailDeps.projection.logPosition(), logHead.highWaterMark()); }, { timeout: 15_000 });
  } finally { logHead.close(); }
  const firstLogs = await readRunSection(detailDeps, runId, "logs");
  assert.ok(firstLogs.section === "logs" && firstLogs.payload.nextCursor.state === "present");
  const cursor = firstLogs.payload.nextCursor.value;
  const history = ItemAttemptHistoryResponseSchema.parse(itemHistory.read(runId, { limit: 1 }));
  assert.equal(history.state, "available");
  const failed = await readRunSection(detailDeps, failedId, "failure");
  assert.ok(failed.section === "failure" && failed.payload.state === "available");
  const expected = [
    ["", JSON.stringify(await readRunDetail(detailDeps, runId))],
    ["/logs", JSON.stringify(firstLogs)],
    [`/logs?cursor=${encodeURIComponent(cursor)}`, JSON.stringify(await readRunSection(detailDeps, runId, "logs", { cursorInput: cursor }))],
    ["/workbook-writes", JSON.stringify(await readRunSection(detailDeps, runId, "workbook-writes"))],
    ["/failure", JSON.stringify(await readRunSection(detailDeps, runId, "failure"))],
    ["/receipt", receipt],
    ["/attempt-history?limit=1", JSON.stringify(history)],
  ] as const;

  const inCapture = new AsyncLocalStorage<boolean>();
  const readCaptures = captures.readRunCaptureAvailability;
  vi.spyOn(captures, "readRunCaptureAvailability").mockImplementation((...args) =>
    inCapture.run(true, () => readCaptures(...args)));
  const inRequest = new AsyncLocalStorage<boolean>();
  vi.spyOn(Server.prototype, "emit").mockImplementation(function (this: Server, event: string | symbol, ...args: unknown[]) {
    const forward = () => EventEmitter.prototype.emit.call(this, event, ...args);
    return event === "request" ? inRequest.run(true, forward) : forward();
  });
  const main = detailDeps.projection;
  for (const fold of ["ingestAuthority", "rebuildFromAuthority", "reconcileWorkerAuthority"] as const) {
    const original = main[fold].bind(main);
    vi.spyOn(main, fold).mockImplementation(() => {
      if (inRequest.getStore() === true || inPanel.getStore() === true) original();
      else inBackgroundFold.run(true, original);
    });
  }
  let guardHttp = true;
  let refused = 0;
  const refuse = () => {
    refused++;
    throw new Error("request-thread run read touched authority");
  };
  const readSnapshot = database.withAuthorityReadSnapshot.bind(database);
  vi.spyOn(database, "withAuthorityReadSnapshot").mockImplementation(read => {
    const guarded = inPanel.getStore() === true || (guardHttp && inBackgroundFold.getStore() !== true);
    if (guarded && inCapture.getStore() !== true) refuse();
    return readSnapshot(read);
  });
  const transactionGuard = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(refuse);
  vi.spyOn(database.dashboard, "listItemAttemptHistorySources").mockImplementation(refuse);
  vi.spyOn(detailDeps.projection, "runFold").mockImplementation(refuse);
  vi.spyOn(detailDeps.projection, "runLogSnapshot").mockImplementation(refuse);
  await assert.rejects(readRunDetail(detailDeps, runId), /request-thread run read touched authority/u);
  for (const [suffix, body] of expected) assert.equal(await get(suffix), body, suffix);
  assert.equal(await get("/failure", `${origin}/api/v1/runs/${failedId}`), JSON.stringify(failed));

  const assertLogSearch = async () => {
    const logs = RunDetailSectionResponseSchema.parse(JSON.parse(await get("/logs")));
    assert.ok(logs.section === "logs" && logs.payload.nextCursor.state === "present");
    assert.equal(logs.payload.nextCursor.value, cursor);
    const hits = RunLogSearchResponseSchema.parse(JSON.parse(await get("/log-search?q=orded%20note%20199")));
    const expectedSearchRow = logs.payload.rows?.find(row => row.kind === "note" && row.note.message === "Recorded note 199");
    assert.ok(expectedSearchRow);
    assert.equal(hits.indexedNoteIds.length, 201);
    assert.deepEqual(hits.matchedNoteIds, [expectedSearchRow.logId]);
  };
  await assertLogSearch();

  guardHttp = false;
  const day = searchPartitionDay(new Date(run.envelope.enqueuedAt));
  const assertActivityAndPanel = async () => {
    const activity = ActivityPopulationSelectionSchema.parse(JSON.parse(await get(`?from=${day}&to=${day}`, `${origin}/api/v1/reports/activity/population`)));
    const timed = activity.population.find(row => row.runId === runId);
    assert.ok(timed?.terminal);
    assert.equal(timed.durationMs, Date.parse(NOW) - Date.parse(run.envelope.enqueuedAt));
    const measured = await measureRunDetailReads(origin, runId, day);
    assert.equal(measured.panel.value.detail.runId, runId);
    assert.equal(measured.panel.value.logs.rows?.length, 201);
    assert.deepEqual(measured.panel.value.sections.map(section => section.section), ["workbook-writes"]);
  };
  await assertActivityAndPanel();

  const stream = new AbortController();
  const events = await fetch(`${origin}/events/v1?topics=${encodeURIComponent(`dashboard-day:${day},run:${runId}`)}`, { signal: stream.signal });
  assert.ok(events.ok && events.body !== null);
  const reader = events.body.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes("\"run-panel\"")) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, "the stream closed before the first run panel");
    seen += decoder.decode(chunk.value, { stream: true });
  }
  assert.ok(createColdHub);
  const coldHub = createColdHub();
  try {
    const cold = await coldHub.connect({ day, run: runId });
    const opening = cold.initial.find(item => item.type === "snapshot") ?? await cold.next();
    assert.ok(opening?.type === "snapshot");
    assert.ok(opening.rows.some(row => row.model === "run-panel" && row.key === runId && row.value.state === "available"));
    let panelRefusals = 0;
    probePanel = () => {
      const before = refused;
      try { database.withAuthorityReadSnapshot(() => undefined); }
      finally { panelRefusals += refused - before; }
    };
    const admittedId = randomUUID();
    transactionGuard.mockImplementation(transact);
    transact(({ runs, runStateFacts }) => {
      runs.enqueue(RunRecordSchema.parse({ ...run, envelope: { ...run.envelope, runId: admittedId, itemId: admittedId, traceId: "pl-170000-2224" } }));
      runStateFacts.admit(admittedId, { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Later run", subtitle: null });
    });
    transactionGuard.mockImplementation(refuse);
    main.ingestAuthority();
    await vi.waitFor(() => { assert.ok(panelRefusals > 0, "a panel read started by a background fold must still be refused"); }, { timeout: 15_000 });
  } finally {
    probePanel = undefined;
    coldHub.close();
    stream.abort();
    await reader.cancel().catch(() => undefined);
  }
  assert.notEqual(main.health().state, "degraded");
  guardHttp = true;
  let foldRefusals: number | undefined;
  vi.spyOn(runDetails, "readRunAttemptHistoryBody").mockImplementationOnce(() => {
    const before = refused;
    main.rebuildFromAuthority();
    foldRefusals = refused - before;
    throw new Error("request-triggered fold was not refused");
  });
  await (await fetch(`${path}/attempt-history?limit=1`)).text();
  assert.equal(foldRefusals, 1, "a fold reached from an HTTP request must still be refused");
});

describe("recorded operation display data", () => {


  it("keeps a recorded operation display snapshot as plain data across close and reopen", async () => {
    const harness = await executorHarness({ descriptor: actionBindingCompiled.descriptor });
    const { database, clock, path } = harness.authority;
    const plain = actionBindingQueuedRun(clock.now().toISOString());
    const snapshot = { contentDigest: "0".repeat(64), invocations: [] };
    const queued = { ...plain, envelope: { ...plain.envelope, operationDisplayCapability: "complete" as const, operationDisplaySnapshot: snapshot } };
    database.authority.runs.enqueue(queued);
    const authorityGeneration = database.getMeta().authorityGeneration;
    harness.authority.closeDatabase();

    const reopened = SyntheticAuthorityDatabase.open(
      { path, busyTimeoutMs: 250, migrationOwner: "operation-display-snapshot-reopen-test" },
      { clock },
    );
    try {
      const stored = reopened.authority.runs.get(UUID_5);
      assert.ok(stored);
      assert.deepEqual(stored.envelope.operationDisplaySnapshot, snapshot);
      assert.equal(reopened.getMeta().authorityGeneration, authorityGeneration);
    } finally {
      reopened.close();
    }
  });

});


it("keeps model failures retryable across Queue, Run Detail sections and notifications", async () => {
  const code = "DASHBOARD_READ_MODEL_UNAVAILABLE";
  const paths = ["/api/v1/dashboard?day=2026-09-09", `/api/v1/runs/${UUID_5}/logs`, "/api/v1/notifications",
    `/api/v1/notifications/${UUID_5}/target`];
  const { readModel, publish } = createReadModel(() => {});
  let failure: Error;
  const refuse = (): never => { throw failure; };
  const { app, projection } = await harness({ notifications: () => ({
    snapshot: refuse, target: refuse, status: () => ({ state: "ready", pending: 0 }),
  }) });
  const queue = vi.spyOn(projection, "servedDashboardDay").mockImplementation(refuse);
  const section = vi.spyOn(runDetails, "readRunSectionBody").mockImplementation(refuse);
  try {
    for (const state of ["rebuilding", "degraded", "missing"]) {
      if (state === "degraded") publish({ state: "degraded" });
      const signal = state === "rebuilding" ? AbortSignal.abort(new DOMException("deadline", "TimeoutError")) : undefined;
      const opened = modelBodies.openRunBodies(state === "missing" ? undefined : readModel,
        { kind: "detail", runId: UUID_5, captures: { state: "absent", reason: "no-captures" } }, "{}",
        { signal, unwrap: body => body, panel: refuse });
      const rejected = await opened.catch((error: unknown) => error);
      assert.ok(rejected instanceof CatalogedError, state);
      failure = rejected;
      for (const path of paths) {
        const response = await app.request(path);
        assert.equal(response.status, 503, path);
        assert.deepEqual(await response.json(), { state: "error", code, message: ERROR_CATALOG[code].text, retryable: true }, path);
      }
    }
  } finally {
    queue.mockRestore();
    section.mockRestore();
    await disposeHttpRouteHarness();
  }
});

describe("run detail HTTP parameters", () => {
  afterEach(disposeHttpRouteHarness);

  it("validates run IDs before reading details and attempt history queries before reading history", async () => {
    const h = await harness();
    const path = `/api/v1/runs/${UUID_5}`;
    const detail = await h.app.request(path);
    assert.equal(detail.status, 404);
    assert.equal(await detail.text(), `{"state":"error","code":"TARGET_NOT_FOUND","message":"run ${UUID_5} is absent from canonical authority","retryable":false}`);
    const history = await h.app.request(`${path}/attempt-history?limit=1`);
    assert.equal(history.status, 200);
    assert.equal(await history.text(), `{"schemaVersion":1,"state":"unavailable","selected":{"state":"absent","disposition":"absent","runId":"${UUID_5}"},"reason":"run-not-found"}`);

    for (const invalid of ["/api/v1/runs/malformed", "/api/v1/runs/malformed/attempt-history",
      `${path}/attempt-history?limit=1&limit=2`, `${path}/attempt-history?limit=1&extra=unused`,
      `${path}/attempt-history?limit=1e0`]) {
      const response = await h.app.request(invalid);
      assert.equal(response.status, 400, invalid);
      assert.equal((await json(response)).code, "SCHEMA_INVALID");
    }
  });

  it("serves a retired workflow's attempt history and next cursor without the stored workflow ID", async () => {
    const h = await harness();
    const itemId = uuidOf(9880);
    const firstBase = runRecordOf({ seed: 881, attempt: 1, workflow: "retired-workflow" });
    const first = RunRecordSchema.parse({ ...firstBase, envelope: { ...firstBase.envelope, itemId } });
    const secondBase = runRecordOf({ seed: 882, attempt: 2, workflow: "retired-workflow" });
    const second = RunRecordSchema.parse({ ...secondBase, envelope: { ...secondBase.envelope, itemId, retryOf: first.envelope.runId } });
    for (const run of [first, second]) h.database.authority.runs.enqueue(run);
    const path = `/api/v1/runs/${first.envelope.runId}/attempt-history?limit=1`;
    const body = await (await h.app.request(path)).text();
    const history = ItemAttemptHistoryResponseSchema.parse(JSON.parse(body));
    assert.ok(history.state === "available");
    assert.deepEqual([history.item.workflowId, ...history.page.entries.map(entry => entry.workflowId)], ["unavailable-workflow", "unavailable-workflow"]);
    assert.match(body, /"selected":\{[^}]*"workflowId":"unavailable-workflow"/u);
    assert.ok(history.page.nextCursor);
    const cursor: unknown = JSON.parse(Buffer.from(history.page.nextCursor, "base64url").toString("utf8"));
    assert.ok(typeof cursor === "object" && cursor !== null && !("workflowId" in cursor));
    const nextBody = await (await h.app.request(`${path}&cursor=${encodeURIComponent(history.page.nextCursor)}`)).text();
    const next = ItemAttemptHistoryResponseSchema.parse(JSON.parse(nextBody));
    assert.ok(next.state === "available");
    assert.deepEqual(next.page.entries.map(entry => [entry.runId, entry.workflowId]), [[second.envelope.runId, "unavailable-workflow"]]);
    assert.doesNotMatch(body + JSON.stringify(cursor) + nextBody, /retired-workflow/u);
  });
});
