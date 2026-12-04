import assert from "node:assert/strict";
import { Hono } from "hono";
import { afterEach, it } from "vitest";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { composeQueueSummaries } from "../../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createNotificationDisplayContext } from "../../../../src/backend/runs/queries/notification-display.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createRunQueueProjection } from "../../../../src/backend/runs/projections/run-queue-projection.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import type { DashboardApp } from "../../../../src/backend/transports/http/routes/api-types.js";
import { registerQueueRoutes } from "../../../../src/backend/transports/http/routes/queue.js";
import { DashboardStreamHub } from "../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL } from "../../../../src/models/dashboard/assistant.js";
import { DashboardDayWireSchema } from "../../../../src/models/dashboard/projection.js";
import { NO_INTAKE_PROJECTIONS, UNWIRED_INTAKE_PARSER } from "../../../support/fixtures/intake-kernel-seams.js";
import { APP_VERSION, commitFixtureHealthObservation, DAY, DESCRIPTOR_SET_HASH, notificationRecordOf, queuedEventOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { runningWorkerView } from "../../../support/helpers/backend/fake-worker-port.js";
import { createRunQueueProjectionTestWorld } from "../../../support/helpers/backend/run-queue-projection-world.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

const { world, cleanup } = createRunQueueProjectionTestWorld();
afterEach(cleanup);

it("retries a failed log rebuild while Queue remains available from authority", async () => {
  const w = await world();
  queuedEventOf(w, { seed: 1 });
  let failuresRemaining = 1;
  const projection = createRunQueueProjection({
    timeline: {
      ...w.timeline,
      page(input) {
        if (failuresRemaining > 0) {
          failuresRemaining -= 1;
          throw new Error("simulated transient timeline read failure");
        }
        return w.timeline.page(input);
      },
    },
    reader: w.runReader,
    stateRoot: w.stateRoot,
    clock: w.clock,
    appVersion: APP_VERSION,
    descriptorSetHash: DESCRIPTOR_SET_HASH,
    ledger: createTransactionHistory(w.database.authority),
    authority: w.authority,
    descriptors: { resolve: () => undefined },
  });

  projection.rebuildFromAuthority();
  projection.rebuildFromTimeline();
  assert.equal(projection.logHealth().state, "degraded");
  assert.match(projection.logHealth().lastError ?? "", /timeline rebuild failed/);
  assert.throws(() => projection.runLogSnapshot(uuidOf(1)), /log projection is degraded/);
  assert.deepEqual(projection.buildDashboardDayWire(DAY).queueSurfaces.map(row => row.runId), [uuidOf(1)]);

  projection.ingestFromTimeline();
  assert.equal(projection.logHealth().state, "live");
  assert.ok(projection.runFold(uuidOf(1)));

  queuedEventOf(w, { seed: 2 });
  projection.ingestAuthority();
  projection.ingestFromTimeline();
  assert.deepEqual(projection.buildDashboardDayWire(DAY).queueSurfaces.map(row => row.runId), [uuidOf(1), uuidOf(2)]);
});

it("keeps a connected day cursor contiguous across a log-only poll", async () => {
  const w = await world();
  const { workflow, runId, traceId, attempt, ts } = queuedEventOf(w, { seed: 1 });
  const writer = createTimelineEmitter({ repository: w.timeline, clock: w.clock, pid: 4243 });
  const task = { workflow, runId, traceId, attempt, ts, parentSpanPath: traceId, spanPath: `${traceId}/searching#1.1` };
  const hub = new DashboardStreamHub({ projection: w.projection, backfillGaps: { detected: () => assert.fail("unexpected stream backfill") } });
  try {
    const connection = await hub.connect({ day: DAY });
    const baseline = connection.initial.find(event => event.type === "snapshot");
    assert.ok(baseline);

    writer.emit({ ...task, t: "data.observed", observedAt: ts, nodeId: "searching", taskId: "ucpath/search-person-org",
      points: [{ direction: "read", field: "selection", values: [
        { key: "selection.status", state: "allowed", classification: "safe-diagnostic", transform: "allow", value: "resolved" },
      ] }] });
    writer.emit({ ...task, t: "transaction.fenced", spanPath: `${traceId}/searching/commit`, node: "searching", taskId: "ucpath/create-termination" });
    w.projection.ingestFromTimeline();
    const afterLogs = w.projection.cursor();
    assert.deepEqual(w.projection.runLogSnapshot(runId).entries.map(({ event }) => event.t), ["data.observed", "transaction.fenced"]);

    writer.emit({ ...task, t: "span.started", kind: "task", name: "searching" });
    w.projection.ingestAuthority();
    w.projection.ingestFromTimeline();
    const change = await connection.next();
    assert.equal(change?.type, "change");
    assert.equal(change.cursor, `pc:${Number(baseline.cursor.slice(3)) + 1}`);
    assert.equal(change.after, baseline.cursor);
    assert.equal(afterLogs, baseline.cursor, "folded log activity moves no cursor");
    connection.close();
  } finally {
    hub.close();
  }
});

it("advances a replica past filtered log spans and folds subsequent Queue spans", async () => {
  const w = await world();
  const { workflow, runId, traceId, attempt, ts } = queuedEventOf(w, { seed: 1 });
  const pages: Parameters<typeof w.timeline.page>[0][] = [];
  const replica = createRunQueueProjection({
    replica: true, timeline: { ...w.timeline, page(input) { pages.push(input); return w.timeline.page(input); } },
    reader: w.runReader, stateRoot: w.stateRoot, clock: w.clock, appVersion: APP_VERSION,
    descriptorSetHash: DESCRIPTOR_SET_HASH, ledger: createTransactionHistory(w.database.authority),
    authority: w.authority, descriptors: { resolve: () => undefined },
  });
  const writer = createTimelineEmitter({ repository: w.timeline, clock: w.clock, pid: 4243 });
  replica.ingestFromTimeline();
  pages.length = 0;
  writer.emit({ t: "transaction.previewed", workflow, runId, traceId, attempt, ts, spanPath: `${traceId}/searching/commit`,
    node: "searching", subject: "match", externalCommit: "none" });
  const through = w.timeline.highWaterMark();
  replica.ingestFromTimeline();
  assert.ok(pages.length > 0);
  for (const page of pages) {
    assert.ok(page.spanTypes?.includes("run.queued"));
    assert.equal(page.spanTypes?.includes("transaction.previewed"), false);
  }
  assert.deepEqual(replica.runLogSnapshot(runId).entries, []);
  pages.length = 0;
  queuedEventOf(w, { seed: 2 });
  replica.ingestFromTimeline();
  assert.equal(pages[0]?.after, through);
  assert.ok(replica.runFold(uuidOf(2)));
});

it.each(["data.observed", "transaction.fenced"] as const)("ignores %s log evidence for state-backed notifications and Queue", async type => {
  const w = await world();
  const descriptor = personLookupDescriptor;
  const retained = { ...descriptor, version: descriptor.version - 1 };
  const relevant = queuedEventOf(w, { seed: 1, descriptor: retained, displayName: "Synthetic older run" });
  const unrelated = queuedEventOf(w, { seed: 2, descriptor });
  const notice = notificationRecordOf({ seed: 1, title: "Run needs attention", lastSeenAt: relevant.ts });
  w.database.authority.notifications.create(notice);

  const unexpected = (): never => { throw new Error("unexpected write or Activity read"); };
  const runReader = new RunRecordService({ database: w.database, clock: w.clock, ids: { uuid: unexpected }, publishQueued: unexpected });
  const summaries = composeQueueSummaries(w.database);
  let queueReads = 0;
  const makeProjection = () => {
    const projection = createOperatorProjection({
      database: w.database, stateRoot: w.stateRoot, clock: w.clock,
      appVersion: APP_VERSION, descriptorSetHash: DESCRIPTOR_SET_HASH,
      reader: {
        read: runId => runReader.read(runId), list: input => runReader.list(input),
        withRunTreeSnapshot: (ids, read) => runReader.withRunTreeSnapshot(ids, read),
        summaries: { ...summaries, activity: unexpected, queue(input) { queueReads += 1; return summaries.queue(input); } },
      },
      ledger: createTransactionHistory(w.database.authority),
      descriptors: { resolve: workflow => workflow === descriptor.id ? descriptor : undefined },
      workerMembers: () => [],
    });
    projection.rebuildFromAuthority();
    assert.equal(projection.health().state, "live");
    return projection;
  };
  const append = ({ workflow, runId, traceId, attempt, ts }: typeof relevant) => {
    const writer = createTimelineEmitter({ repository: w.database.authority.timelineEvents, clock: w.clock, pid: 4243 });
    const base = { t: type, ts, workflow, runId, traceId, attempt, spanPath: `${traceId}/removed-node/commit` };
    writer.emit(type === "transaction.fenced" ? { ...base, node: "removed-node", taskId: "ucpath/search-person-org" }
      : { ...base, observedAt: ts, nodeId: "removed-node", taskId: "ucpath/search-person-org", points: [
        { direction: "read", field: "selection", values: [
          { key: "selection.status", state: "allowed", classification: "safe-diagnostic", transform: "allow", value: "resolved" },
        ] },
      ] });
  };
  const evidence = w.database.trackAuthorityRuns(["run_state_facts"]);
  const read = runReader.read.bind(runReader);
  const noticeDisplay = createNotificationDisplayContext({
    read, descriptor: workflow => workflow === descriptor.id ? descriptor : undefined,
    receipt: id => w.database.authority.evidenceReceipts.findByRun(id),
    runStateFacts: w.database.authority.runStateFacts,
    presentation: {
      listCheckpoints: (workflow, item) => w.database.authority.runCheckpoints.listByItem(workflow, item),
      listGateResults: id => w.database.authority.gateResults.listByRun(id),
    },
    checkpoints: { listByAttempt: (workflow, item, node, attempt) => w.database.authority.runCheckpoints.listByAttempt(workflow, item, node, attempt) },
    command: id => w.database.authority.commands.get(id),
  });
  const noticeContext = () => w.database.withAuthorityReadSnapshot(() => {
    const revision = evidence();
    assert.ok(revision);
    return noticeDisplay(notice, revision, read);
  });
  const projection = makeProjection();
  const cursor = projection.cursor();
  const visible = { state: "available", workflow: descriptor.label, subject: "Synthetic older run" };
  projection.buildDashboardDayWire(DAY);
  assert.deepEqual(noticeContext(), visible);
  assert.equal(queueReads, 1);

  append(unrelated);
  projection.ingestFromTimeline();
  projection.buildDashboardDayWire(DAY);
  assert.deepEqual(noticeContext(), visible);
  assert.equal(queueReads, 1, "log evidence for another same-day run reuses the warm day");

  const unrelatedRun = w.database.authority.runs.get(unrelated.runId);
  assert.ok(unrelatedRun);
  const notes = createNoteTimelineWriter({ repository: w.database.authority.timelineEvents, clock: w.clock });
  notes.emitRunLog({ workflow: unrelated.workflow, level: "step", message: "Synthetic task note",
    address: { runId: unrelated.runId, traceId: unrelated.traceId, attempt: unrelated.attempt,
      spanPath: `${unrelated.traceId}/searching#1.1` } }, unrelatedRun);
  projection.ingestFromTimeline();
  assert.equal(projection.cursor(), cursor);
  projection.buildDashboardDayWire(DAY);
  assert.deepEqual(noticeContext(), visible);
  assert.equal(queueReads, 1, "a standalone note for an unread timeline reuses the warm day");

  assert.equal(w.database.authority.runs.updatePresentation({ runId: unrelated.runId, expectedVersion: unrelatedRun.version,
    displayName: "Renamed other run", now: unrelated.ts }).state, "applied");
  projection.buildDashboardDayWire(DAY);
  assert.deepEqual(noticeContext(), visible);
  assert.equal(queueReads, 2, "a row patch retains the notice's timeline observation");

  append(relevant);
  projection.ingestFromTimeline();
  assert.equal(projection.cursor(), cursor);
  assert.deepEqual(noticeContext(), visible, "a diagnostic log cannot change state evidence");
  projection.buildDashboardDayWire(DAY);
  assert.equal(queueReads, 2, "notice display evidence does not invalidate the day");

  const { workflow, runId, traceId, attempt, ts } = relevant;
  w.writer.emit({ t: "span.started", kind: "task", workflow, runId, traceId, attempt, ts,
    spanPath: `${traceId}/removed-node#1.1`, parentSpanPath: traceId, name: "Removed step" });
  assert.deepEqual(noticeContext(), { state: "workflow-only", workflow: descriptor.label }, "a recorded incompatible step invalidates the cached subject");
});

it.each(["empty", "previous claim"] as const)("refreshes a worker's %s lookup before polling an off-month claim", async previous => {
  const w = await world();
  const older = queuedEventOf(w, { seed: 1, priority: "bulk" });
  const newer = queuedEventOf(w, { seed: 2, enqueuedAt: "2026-07-31T17:00:00.000Z" });
  const slot = w.database.withAuthorityTransaction(({ workerPools, workerSlots }) => {
    const plan = workerPools.plan({ workflow: older.workflow, expectedVersion: 0, desiredWorkers: 1,
      requestedBy: "local-operator", now: older.ts });
    assert.equal(plan.state, "applied");
    return workerSlots.allocate({ workflow: older.workflow, poolIndex: 1, now: older.ts });
  });
  if (previous === "previous claim") {
    w.writer.emit({ t: "run.claimed", workflow: older.workflow, ts: older.ts, runId: older.runId, traceId: older.traceId,
      attempt: older.attempt, spanPath: older.traceId, workerId: slot.workerId });
  }
  const unexpected = (): never => { throw new Error("unexpected queue publication"); };
  const runReader = new RunRecordService({ database: w.database, clock: w.clock, ids: { uuid: unexpected }, publishQueued: unexpected });
  const worker = runningWorkerView(slot);
  const createProjection = () => {
    const projection = createOperatorProjection({
      database: w.database, reader: {
        read: runId => runReader.read(runId), list: input => runReader.list(input),
        withRunTreeSnapshot: (ids, read) => runReader.withRunTreeSnapshot(ids, read),
        summaries: { ...composeQueueSummaries(w.database), activity: unexpected },
      },
      stateRoot: w.stateRoot, clock: w.clock, appVersion: APP_VERSION, descriptorSetHash: DESCRIPTOR_SET_HASH,
      ledger: createTransactionHistory(w.database.authority), workerMembers: () => [worker],
      descriptors: { resolve: workflow => workflow === older.workflow ? personLookupDescriptor : undefined },
    });
    projection.rebuildFromAuthority();
    assert.equal(projection.health().state, "live");
    return projection;
  };
  const projection = createProjection();
  const cursor = projection.cursor();
  const before = projection.buildDashboardDayWire(DAY);
  assert.deepEqual(before.workerCards[0]?.lastRun, previous === "empty" ? { state: "unavailable", reason: "no-run-recorded" }
    : { state: "present", runId: older.runId, traceId: older.traceId });
  assert.equal(projection.buildDashboardDayWire(DAY), before);

  const runtime = w.database.authority.runtimeConfig.get();
  assert.ok(runtime);
  const claimed = runReader.claimNext({ commandId: uuidOf(30), workflow: newer.workflow, workerId: slot.workerId,
    runtimeConfig: { generation: runtime.generation, settingsRevision: runtime.settingsRevision,
      settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
  assert.ok(claimed.state === "applied");
  assert.equal(claimed.run.envelope.runId, newer.runId);
  assert.equal(projection.cursor(), cursor);
  const expected = { state: "present", runId: newer.runId, traceId: newer.traceId };
  const fresh = createProjection().buildDashboardDayWire(DAY);
  assert.deepEqual(fresh.workerCards[0]?.lastRun, expected);
  const warm = projection.buildDashboardDayWire(DAY);
  assert.deepEqual(warm.workerCards[0]?.lastRun, expected);
  assert.deepEqual(warm.monthCounts, before.monthCounts);
  assert.equal(warm.snapshotCursor, cursor);
});

it("shares an unchanged day across a GET and stream connects and refreshes it when the runs change", async () => {
  const w = await world();
  queuedEventOf(w, { seed: 1 });
  const unrelated = queuedEventOf(w, { seed: 3, enqueuedAt: "2026-07-31T17:00:00.000Z" });
  const summaries = composeQueueSummaries(w.database);
  let queueReads = 0;
  let daySnapshots = 0;
  let runLists = 0;
  const unexpected = (): never => { throw new Error("unexpected write or Activity read"); };
  const runReader = new RunRecordService({ database: w.database, clock: w.clock, ids: { uuid: unexpected }, publishQueued: unexpected });
  const configIdentity = w.database.authority.runtimeConfig.get();
  assert.ok(configIdentity);
  let nextAudit = 100;
  const kernel = createCommandKernel({ authority: w.database, lifecycle: runReader, clock: w.clock,
    ids: { uuid: () => uuidOf(nextAudit++) }, appVersion: APP_VERSION, configIdentity,
    authorityProfileId: w.database.getMeta().profileId, prepareAssistantModelPreference: async () => () => true,
    descriptors: { resolve: () => undefined }, writeResolution: { recheck: unexpected, resolveAbsent: unexpected },
    workerRuntime: { pool: { admit: unexpected, assertMember: unexpected, start: unexpected, ensure: unexpected,
      stop: unexpected, remove: unexpected, direct: unexpected, browser: unexpected, checkParkedWrite: unexpected } },
    intakeParser: UNWIRED_INTAKE_PARSER, intakeProjections: NO_INTAKE_PROJECTIONS,
  });
  const projection = createOperatorProjection({
    database: w.database,
    reader: {
      read: runId => runReader.read(runId),
      withRunTreeSnapshot: (ids, read) => runReader.withRunTreeSnapshot(ids, read),
      list(input) {
        runLists += 1;
        return runReader.list(input);
      },
      summaries: { ...summaries, activity: unexpected, withSnapshot(read) {
        daySnapshots += 1;
        return summaries.withSnapshot(read);
      }, queue(input) {
        assert.equal(input.fromDay, DAY);
        assert.equal(input.toDay, DAY);
        queueReads += 1;
        return summaries.queue(input);
      } },
    },
    stateRoot: w.stateRoot,
    clock: w.clock,
    appVersion: APP_VERSION,
    descriptorSetHash: DESCRIPTOR_SET_HASH,
    ledger: createTransactionHistory(w.database.authority),
    descriptors: { resolve: () => undefined },
    workerMembers: () => [],
  });
  projection.rebuildFromTimeline();
  assert.equal(projection.health().state, "live");
  const app: DashboardApp = new Hono();
  registerQueueRoutes(app, { queue: { day: day => projection.buildDashboardDayWire(day) },
    startPlans: { plan: unexpected, previewWarnings: unexpected } });
  const hub = new DashboardStreamHub({ projection, backfillGaps: { detected: unexpected } });
  try {
    const readDay = (ifNoneMatch?: string) => app.request(`/api/v1/dashboard?day=${DAY}`,
      ifNoneMatch === undefined ? {} : { headers: { "If-None-Match": ifNoneMatch } });
    const first = await readDay();
    assert.equal(first.status, 200);
    const tag = first.headers.get("ETag");
    assert.ok(tag, "the first Queue response supplies a validator");
    assert.equal(first.headers.get("Cache-Control"), "private, no-cache");
    const firstWire = DashboardDayWireSchema.parse(await first.json());
    assert.equal(queueReads, 1);
    for (let tab = 0; tab < 2; tab += 1) {
      const connection = await hub.connect({ day: DAY });
      const snapshot = connection.initial.find(event => event.type === "snapshot");
      assert.ok(snapshot);
      // Each fresh connection mints its own cursor; the reused day is stamped with it.
      assert.equal(JSON.stringify(snapshot.payload), JSON.stringify({ ...firstWire, snapshotCursor: snapshot.cursor }));
      connection.close();
    }
    const wire = { ...firstWire, snapshotCursor: projection.cursor() };
    const restamped = await readDay(`W/${tag}`);
    assert.equal(restamped.status, 200, "a minted cursor changes the day's validator");
    assert.deepEqual(await restamped.json(), wire);
    const currentTag = restamped.headers.get("ETag");
    assert.ok(currentTag);
    const listsBeforeDiagnostics = runLists;
    const cursorBeforeDiagnostics = projection.cursor();
    const debug = createDebugEventWriter({ repository: w.timeline, clock: w.clock, build: APP_VERSION });
    assert.equal(debug.emit({ category: "boot", phase: "failed", correlationId: uuidOf(99),
      area: "integration", reason: "unrelated-timeline-write" }).state, "queued");
    commitFixtureHealthObservation(w.database, w.clock.now().toISOString());
    projection.ingestFromTimeline();
    projection.reconcileWorkerAuthority();
    assert.equal(runLists, listsBeforeDiagnostics, "unrelated authority changes skip the canonical run listing");
    assert.equal(projection.cursor(), cursorBeforeDiagnostics);
    const repeated = await readDay();
    assert.equal(repeated.status, 200);
    assert.deepEqual(await repeated.json(), wire);
    assert.equal(repeated.headers.get("ETag"), currentTag);
    const beforeValidation = daySnapshots;
    const validated = await readDay(`"older", W/${currentTag}`);
    assert.equal(validated.status, 304);
    assert.equal(validated.headers.get("ETag"), currentTag);
    assert.equal(validated.headers.get("Cache-Control"), "private, no-cache");
    assert.equal(await validated.text(), "");
    assert.equal(daySnapshots, beforeValidation, "the SQLite source check already owns the snapshot for a cache hit");
    assert.equal(queueReads, 1, "every unchanged request reuses the day build");

    const preferenceId = uuidOf(97);
    const preference = await kernel.executeAssistantModelPreference({
      commandId: preferenceId, requestedAt: w.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
      family: "assistant-model-preference", type: "set-assistant-model-preference",
      target: { profileId: w.database.getMeta().profileId, epoch: 0, expectedRevision: 0 },
      payload: { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT },
    });
    assert.equal(preference.state, "applied");
    assert.ok(w.database.authority.commandAudits.findByCommand(preferenceId));
    const afterPreference = await readDay();
    assert.equal(afterPreference.status, 200);
    assert.deepEqual(await afterPreference.json(), wire);
    assert.equal(queueReads, 1, "a journaled assistant preference reuses the unchanged Queue day");

    const rename = (commandId: string, runId: string, displayName: string) => kernel.execute({
      commandId, requestedAt: w.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
      family: "run", type: "rename", target: { runId, expectedVersion: 1 }, payload: { displayName },
    });
    assert.equal(rename(uuidOf(98), unrelated.runId, "Renamed July run").state, "applied");
    assert.equal(projection.cursor(), cursorBeforeDiagnostics);
    const afterUnrelatedRename = await readDay();
    assert.equal(afterUnrelatedRename.status, 200);
    assert.deepEqual(await afterUnrelatedRename.json(), wire);
    assert.equal(queueReads, 1, "renaming an unlinked run outside the month reuses the day build");

    assert.equal(rename(uuidOf(99), uuidOf(1), "Renamed August run").state, "applied");
    const afterSelectedRename = await readDay(currentTag);
    assert.equal(afterSelectedRename.status, 200);
    assert.notEqual(afterSelectedRename.headers.get("ETag"), currentTag);
    assert.deepEqual(DashboardDayWireSchema.parse(await afterSelectedRename.json()).queueSurfaces[0]?.displayName,
      { state: "present", value: "Renamed August run" });
    assert.equal(queueReads, 2, "renaming a selected run invalidates its cached day before the next poll");

    queuedEventOf(w, { seed: 2 });
    const updated = await readDay();
    assert.equal(updated.status, 200);
    assert.notDeepEqual(await updated.json(), wire);
    assert.equal(queueReads, 3, "a selected-day insertion invalidates the cached day before the next poll");

    queuedEventOf(w, { seed: 4, enqueuedAt: "2026-08-04T17:00:00.000Z" });
    const afterMonthInsertion = await readDay();
    assert.equal(afterMonthInsertion.status, 200);
    assert.deepEqual(DashboardDayWireSchema.parse(await afterMonthInsertion.json()).monthCounts,
      [{ day: DAY, count: 2 }, { day: "2026-08-04", count: 1 }]);
    assert.equal(queueReads, 3, "new month counts reuse the untouched selected-day summaries");

    w.database.authority.runs.holdAdmission({ commandId: uuidOf(96), runtimeGeneration: configIdentity.generation, reason: "shutdown" });
    assert.equal(w.database.authority.runs.admission().state, "draining");
    assert.equal(projection.cursor(), cursorBeforeDiagnostics);
    assert.equal((await readDay()).status, 200);
    assert.equal(queueReads, 4, "a journaled application admission hold invalidates the day before polling");
  } finally {
    hub.close();
  }
});
