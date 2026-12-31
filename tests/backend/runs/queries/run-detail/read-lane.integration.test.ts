import assert from "node:assert/strict";
import { z } from "zod";
import { it, vi } from "vitest";
import { createRunDetailView } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { RunRecordService } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createNoteTimelineWriter } from "../../../../../src/backend/storage/events/note-timeline-writer.js";
import { LanePanelSchema } from "../../../../../src/backend/runs/queries/run-detail/read-lane.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { openLogDatabases } from "../../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { prepareReadLaneStart, readLaneLogSources } from "../../../../../src/backend/storage/sqlite/read-lane-admission.js";
import { createModelReplica } from "../../../../../src/backend/storage/sqlite/read-model/model-replica.js";
import { createReadModel, setRunViewFacts } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { RunDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { trustWorld } from "../../../../support/helpers/backend/trust-authority-fixture.js";
import { captureLogs } from "../../../../support/helpers/storage/captured-logs.js";

const served = z.strictObject({ state: z.literal("served"), body: z.string() });

it("opens Run Detail using scoped timeline pages without listing all runs", async () => {
  const fixture = await trustWorld();
  const { database, profile, world: { clock } } = fixture;
  const store = openLogDatabases(profile.path, profile.stateRoot);
  const sources: { close(): void }[] = [];
  const listing = vi.spyOn(RunRecordService.prototype, "list");
  try {
    const captured = captureLogs(database);
    const original = fixture.create(830);
    const peer = fixture.create(832);
    const emitter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock });
    for (const run of [original, peer]) {
      emitter.emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Fixture run" }));
    }
    store.apply(captured.mutations.splice(0));

    const start = prepareReadLaneStart(profile.admission, database, "navigation");
    const logSources = readLaneLogSources(start, 500, resource => sources.push(resource));
    const timeline = logSources.timeline();
    const requestedRuns: (string | undefined)[] = [];
    const replayed: (string | undefined)[] = [];
    const runView = createRunDetailView({
      start, native: database, history: database,
      logs: { ...logSources, timeline: () => ({ ...timeline, page: request => {
        if (request.spanTypes !== undefined) replayed.push(request.runId);
        requestedRuns.push(request.runId);
        return timeline.page(request);
      } }) },
    });
    const host = createReadModel(request => replica.request(request));
    const replica = createModelReplica({ database, history: database, runView, emit: host.publish });
    setRunViewFacts(host.readModel, JSON.stringify({ operatorName: "Fixture operator", workers: [] }));
    const settle = () => {
      for (let i = 0; i < 20; i++) if (!replica.step()) return;
      throw new Error("model did not settle");
    };
    const read = async (id: string, signal = AbortSignal.timeout(5000)) => {
      const pending = host.readModel.open(`run-detail:${id}`, signal);
      settle();
      return served.parse(JSON.parse(await pending));
    };
    const { runId } = original.envelope;
    listing.mockClear();
    const reply = await read(runId);

    assert.equal(reply.state, "served");
    if (reply.state !== "served") assert.fail("Run Detail refused");
    assert.equal(RunDetailWireSchema.parse(JSON.parse(reply.body)).runId, runId);
    assert.ok(requestedRuns.length > 0);
    assert.deepEqual([...new Set(requestedRuns)], [runId]);
    assert.equal(listing.mock.calls.length, 0);

    requestedRuns.length = 0;
    assert.deepEqual(await read(runId), reply);
    assert.deepEqual(requestedRuns, []);
    const peerPin = new AbortController();
    assert.equal((await read(peer.envelope.runId, AbortSignal.any([peerPin.signal, AbortSignal.timeout(5000)]))).state, "served");
    peerPin.abort();
    assert.equal(listing.mock.calls.length, 0);
    assert.deepEqual([...new Set(requestedRuns)], [peer.envelope.runId]);

    const { workerId } = fixture;
    const { workflow, attempt, traceId } = original.envelope;
    const now = clock.now().toISOString();
    const claimed = database.authority.runs.claimNext({ workflow, workerId, now });
    assert.equal(claimed.state, "claimed");
    if (claimed.state !== "claimed") throw new Error("fixture claim failed");
    assert.equal(claimed.run.envelope.runId, runId);
    settle();
    const step = database.authority.runs.transition({ runId, expectedVersion: claimed.run.version,
      claim: { workerId, claimGeneration: claimed.run.claimGeneration }, now,
      lifecycle: { state: "validating", workerId, claimedAt: now, heartbeatAt: now } });
    assert.equal(step.state, "applied");
    if (step.state !== "applied") throw new Error("fixture transition failed");
    replayed.length = 0;
    settle();
    assert.deepEqual(replayed.filter(id => id === runId), [runId]);
    const active = host.readModel.body(`run-detail:${runId}`);
    assert.equal(active?.seq, database.changes.capturedChangeKey().changeLogSeq);
    const updated = served.parse(JSON.parse(active?.body ?? "null"));
    assert.equal(RunDetailWireSchema.parse(JSON.parse(updated.body)).rowRevision, step.run.version);

    createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock }).emitNote({
      workflow, address: { runId, traceId, attempt, spanPath: traceId }, level: "step", message: "Validation started",
    });
    store.apply(captured.mutations.splice(0));
    replayed.length = 0;
    settle();
    assert.deepEqual(replayed.filter(id => id === runId), [runId]);
    const panel = served.parse(JSON.parse(host.readModel.body(`run-panel:${runId}`)?.body ?? "null"));
    const refreshed = LanePanelSchema.parse(JSON.parse(panel.body));
    assert.equal(refreshed.logsPosition, timeline.highWaterMark());
    assert.ok(refreshed.logs.rows.some(row => row.kind === "note" && row.note.message === "Validation started"));
  } finally {
    listing.mockRestore();
    for (const source of sources) source.close();
    store.close();
    await fixture.dispose();
  }
});
