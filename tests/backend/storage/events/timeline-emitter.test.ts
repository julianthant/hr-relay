import assert from "node:assert/strict";
import { it } from "vitest";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import type { TimelineAppend } from "../../../../src/models/events/timeline.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { failure, foundationFixture, terminalizeFixtureFailure } from "../../../support/helpers/database-foundation/fixtures.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";

function taskSpans(records: readonly TimelineAppend[]) {
  return records.flatMap(({ eventId, payload }) =>
    payload.kind === "span" && "kind" in payload.event && payload.event.kind === "task"
      ? [{ eventId, event: payload.event }] : []);
}

it.each(["failed", "interrupted"] as const)("publishes the complete native task %s pair and a prune removes nothing from state after failure settlement", async outcome => {
  const f = await foundationFixture();
  try {
    const run = f.run;
    const logs = captureLogs(f.db);
    const writer = createTimelineEmitter({ repository: f.db.authority.timelineEvents, clock: f.clock, pid: 123 });
    const common = { ts: f.clock.now().toISOString(), workflow: run.envelope.workflow, runId: run.envelope.runId,
      traceId: run.envelope.traceId, attempt: run.envelope.attempt, kind: "task" as const,
      spanPath: `${run.envelope.traceId}/searching#1`, parentSpanPath: run.envelope.traceId };
    const eligible = { ...common, spanPath: `${run.envelope.traceId}/searching#2` };
    const fullCutoff = "2027-01-01";
    writer.emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Synthetic lookup" }));
    writer.emit({ ...common, t: "span.started", name: "Searching" });
    assert.throws(() => writer.emit({ ...common, attempt: run.envelope.attempt + 1,
      t: "span.ended", outcome }), /timeline-event-owner-mismatch/u);
    writer.emit({ ...eligible, t: "span.started", name: "Searching" });
    f.clock.advanceWall(24 * 60 * 60 * 1000);
    const partialCutoff = f.clock.todayLocal();
    const ts = f.clock.now().toISOString();
    writer.emit({ ...common, ts, t: "span.ended", outcome });
    writer.emit({ ...eligible, ts, t: "span.ended", outcome: "done" });
    f.clock.setWall(new Date(common.ts));
    terminalizeFixtureFailure(f, run, failure());
    const page = { runId: run.envelope.runId };
    const before = f.db.authority.timelineEvents.page(page);
    assert.ok(before.some(record => record.payload.kind === "span" && record.payload.event.t === "run.queued"));
    const spans = taskSpans(logs.timeline());
    const protectedPair = spans.filter(({ event }) => event.spanPath === common.spanPath);
    const eligiblePair = spans.filter(({ event }) => event.spanPath === eligible.spanPath);
    assert.deepEqual(protectedPair.map(({ event }) => event.t), ["span.started", "span.ended"]);
    assert.deepEqual(eligiblePair.map(({ event }) => event.t), ["span.started", "span.ended"]);
    const allIds = spans.map(({ eventId }) => eventId);
    assert.equal(allIds.length, 4);
    const protectedIds = protectedPair.map(({ eventId }) => eventId);
    const files = openLogDatabases(f.path, f.root);
    try {
      files.reconcile();
      files.apply(logs.mutations);
      const reader = openTimelineLogReader(f.root, f.profile.admission.profileBinding, 500);
      try {
        const taskIds = () => taskSpans(reader.page(page)).map(({ eventId }) => eventId);
        assert.deepEqual(taskIds(), allIds);
        assert.equal(files.apply([{ kind: "prune", timelineBefore: partialCutoff }]).pruneDeferred, false);
        assert.deepEqual(taskIds(), allIds);
        f.db.authority.timelineEvents.pruneLogs({ timelineBefore: fullCutoff });
        assert.deepEqual(logs.prunes(), [{ kind: "prune", timelineBefore: fullCutoff }]);
        assert.equal(files.apply(logs.prunes()).pruneDeferred, false);
        assert.deepEqual(taskIds(), protectedIds);
      } finally { reader.close(); }
    } finally { files.close(); }
    assert.deepEqual(f.db.authority.timelineEvents.page(page), before);
  } finally { await f.dispose(); }
});
