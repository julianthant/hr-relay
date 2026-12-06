import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { composeNotificationRoutes } from "../../../../src/backend/app/composition/dashboard/notification-wiring.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { composeQueueSummaries } from "../../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { storedSearchQueuedTitle } from "../../../../src/backend/runs/queries/search.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { IsoInstantSchema, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { APP_VERSION, DESCRIPTOR_SET_HASH, notificationRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { runningWorkerView } from "../../../support/helpers/backend/fake-worker-port.js";
import { settingsFixture } from "../../../support/helpers/backend/settings-activation-fixture.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

it("rebuilds Queue, worker cards, summaries, run search and notification display after the timeline is emptied", async () => {
  const f = await settingsFixture();
  const { database, clock, service } = f;
  try {
    const workflow = personLookupDescriptor.id;
    const { workerId, member } = testAdmittedWorker(database, clock, { path: f.path, workflow, poolIndex: 1, browserSystems: ["ucpath", "crm"] });
    const run = requireLifecycleApplied(service.create(f.request(), { actorId: "local-operator", title: "Settings proof" }));
    const claimed = requireLifecycleApplied(service.claimNext({ commandId: randomUUID(), workflow, workerId,
      runtimeConfig: selectRunRuntime(database.authority) }));
    assert.equal(claimed.envelope.runId, run.envelope.runId);
    const { runId, attempt, traceId } = claimed.envelope;
    const at = IsoInstantSchema.parse(clock.now().toISOString());
    const fence = { workerId, claimGeneration: PositiveIntSchema.parse(claimed.claimGeneration) };
    assert.equal(database.authority.runStateFacts.lastClaim(workerId)?.runId, runId);
    database.withAuthorityTransaction(({ runStateFacts }) => {
      runStateFacts.step(runId, fence, { kind: "step-started", attempt, at, execution: `${traceId}/searching#1.1`, name: "Search" });
      runStateFacts.step(runId, fence, { kind: "step-finished", attempt, at, execution: `${traceId}/searching#1.1`, outcome: "done", notRunReason: null });
    });
    database.authority.notifications.create({ ...notificationRecordOf({ seed: 1, title: "Review run", lastSeenAt: at }),
      links: [{ kind: "run", runId }] });

    const { titleProjection: _title, subjectProjection: _subject, ...descriptor } = personLookupDescriptor;
    const descriptors = { resolve: () => descriptor };
    const notUsed = (): never => { throw new Error("unexpected read in state-only test"); };
    const notices = () => composeNotificationRoutes({ database, clock, lifecycle: service, descriptors,
      assertCurrent: () => undefined, notificationObserver: { status: notUsed, healthDueAt: notUsed, observe: notUsed, observeSources: notUsed, onStatusChange: notUsed, stop: notUsed },
      notificationTarget: notUsed }).snapshot("local-operator");
    const binding = database.getMeta();
    assert.ok(binding.installationId && binding.profileId);
    const mirrored = openLogDatabases(f.path, f.root);
    try { mirrored.reconcile(true); } finally { mirrored.close(); }
    const logs = openTimelineLogReader(f.root, { installationId: binding.installationId, profileId: binding.profileId }, 250);
    try {
      assert.ok(logs.page({ runId }).length > 0);
      const read = () => {
        const timeline = { ...database.authority.timelineEvents, page: logs.page, highWaterMark: logs.highWaterMark, withReadSnapshot: logs.withReadSnapshot };
        const projection = createOperatorProjection({ database, clock, stateRoot: f.root, appVersion: APP_VERSION,
          descriptorSetHash: DESCRIPTOR_SET_HASH, ledger: createTransactionHistory(database.authority),
          descriptors: { resolve: () => personLookupDescriptor },
          reader: { read: id => service.read(id), list: request => service.list(request),
            withRunTreeSnapshot: (ids, work) => service.withRunTreeSnapshot(ids, work),
            summaries: { ...composeQueueSummaries(database), activity: notUsed } },
          workerMembers: () => [runningWorkerView(member)], timeline });
        projection.rebuildFromAuthority();
        assert.equal(projection.health().state, "live");
        const day = projection.buildDashboardDayWire(searchPartitionDay(clock.now()));
        return { rows: day.queueSurfaces, counts: day.monthCounts, workers: day.workerCards, unavailableWorkers: day.unavailableWorkerCards,
          summaries: database.dashboard.readRunSummaries(), search: database.authority.runs.search({ q: runId, scope: "run", facets: {}, limit: 1 }),
          searchTitle: storedSearchQueuedTitle(database, runId), notices: notices() };
      };
      const before = read();
      assert.equal(before.rows[0]?.runId, runId);
      assert.equal(before.rows[0]?.actorId, "local-operator");
      const lastRun = before.workers.find(card => card.workerId === workerId)?.lastRun;
      assert.ok(lastRun?.state === "present", JSON.stringify({ lastRun, unavailable: before.unavailableWorkers }));
      assert.equal(lastRun.step?.state, "done");
      assert.equal(before.summaries[0]?.title, "Settings proof");
      assert.deepEqual(before.search.rows[0]?.metadata.actor, { state: "available", value: "local-operator" });
      assert.equal(before.searchTitle, "Settings proof");
      assert.deepEqual(before.notices[0]?.kind === "notification" && before.notices[0].context,
        { state: "available", workflow: descriptor.label, subject: "Settings proof" });

      using raw = new DatabaseSync(join(f.root, "timeline.db"));
      raw.exec("DELETE FROM timeline_events");
      assert.deepEqual(logs.page({ runId }), []);
      assert.deepEqual(read(), before);
    } finally { logs.close(); }
  } finally { await f.close(); }
});
