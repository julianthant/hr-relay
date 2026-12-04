import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createRunDetailTestWorld } from "../../../support/helpers/backend/run-detail-world.js";
import assert from "node:assert/strict";
import { afterAll, afterEach, describe, it } from "vitest";
import { runDetailLane } from "../../../../src/backend/app/composition/dashboard/run-detail.js";
import { createComposedDashboardReadHost } from "../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { bindRunDetailReadLane, readRunDetail, readRunPanel, readRunSection, type RunDetailQueryDeps } from "../../../../src/backend/runs/queries/run-detail.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";
import { openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { RunPanelSchema } from "../../../../src/models/dashboard/subscription.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { queuedEventOf, uuidOf, type DashboardWorld } from "../../../support/helpers/backend/dashboard-harness.js";
import { makeLogFoldedWorld } from "../../../support/helpers/backend/log-folded-world.js";
import { trustWorld } from "../../../support/helpers/backend/trust-authority-fixture.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const { world, cleanup } = createRunDetailTestWorld(profileFixtures.create);

afterEach(cleanup);

function depsOf(current: DashboardWorld): RunDetailQueryDeps {
  return {
    runReader: current.runReader, timeline: current.timeline,
    stateRoot: current.stateRoot,
    projection: current.projection,
    authority: current.authority,
    descriptors: { resolve: () => undefined },
  };
}

describe("the run panel read", () => {
  it("is the detail, every log page joined into one, and the routes' own values", async () => {
    const current = await makeLogFoldedWorld({ profileFixture: profileFixtures.create });
    try {
      queuedEventOf(current, { seed: 1 });
      const notes = createNoteTimelineWriter({ repository: current.timeline, clock: current.clock, pid: 4242 });
      for (let index = 0; index < 201; index += 1) {
        notes.emitNote({
          workflow: "person-lookup",
          address: { runId: uuidOf(1), attempt: 1, traceId: "pl-100001-0001", spanPath: "pl-100001-0001" },
          level: "step",
          message: `note ${String(index)}`,
        });
      }
      current.projection.ingestFromTimeline();
      const deps = depsOf(current);

      const panel = RunPanelSchema.parse(await readRunPanel(deps, uuidOf(1), new AbortController().signal));
      if (panel.state !== "available") assert.fail("expected an available panel");
      assert.deepEqual(panel.detail, await readRunDetail(deps, uuidOf(1)));
      assert.deepEqual(panel.logs.nextCursor, { state: "absent", reason: "end-of-page" });
      assert.equal(panel.logs.rows?.length, 201);

      const first = await readRunSection(deps, uuidOf(1), "logs");
      if (first.section !== "logs" || first.payload.nextCursor.state !== "present") assert.fail("expected a paged log");
      const second = await readRunSection(deps, uuidOf(1), "logs", first.payload.nextCursor.value);
      if (second.section !== "logs") assert.fail("expected the second log page");
      assert.deepEqual(panel.logs.rows, [...first.payload.rows ?? [], ...second.payload.rows ?? []], "the same rows the pages serve, in order");
      assert.deepEqual(panel.logs.notes, [...first.payload.notes, ...second.payload.notes]);
      assert.deepEqual(panel.sections, [], "a queued run offers none of the panel's sections");
    } finally { await current.dispose(); }
  });

  it("drops a pruned observation from a warm Logs panel when another run advances the timeline", async () => {
    const fixture = await trustWorld();
    const { database, profile, world: { clock } } = fixture;
    const repository = database.authority.timelineEvents;
    const captured = captureLogs(database);
    try {
      const original = fixture.create(830);
      const { workflow, runId, traceId, attempt } = original.envelope;
      const observationId = uuidOf(833);
      const emitter = createTimelineEmitter({ repository, clock, uuid: () => observationId });
      emitter.emit(runQueuedSpanEvent({ run: original, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Original run" }));
      const at = clock.now().toISOString();
      emitter.emit({ t: "data.observed", ts: at, observedAt: at, workflow, runId, traceId, attempt,
        spanPath: `${traceId}/searching#1`, nodeId: "searching", taskId: "ucpath/search-person-org",
        points: [{ direction: "read", field: "results", values: [{ key: "results", state: "allowed",
          classification: "safe-diagnostic", transform: "allow", value: [{ name: "Pruned fixture name" }] }] }] });
      fixture.cancel(original, 831);
      const logs = openLogDatabases(profile.path, profile.stateRoot);
      const timeline = openTimelineLogReader(profile.stateRoot, profile.admission.profileBinding, 500);
      const observed = () => timeline.page({ after: 0, limit: 100, runId, spanTypes: ["data.observed"] });
      try {
        logs.apply(captured.mutations.splice(0));
        const lane = createComposedDashboardReadHost({ admission: profile.admission, database, clock, lanes: ["navigation"] });
        try {
          const deps = { ...fixture.deps, operatorName: () => "Fixture operator" };
          bindRunDetailReadLane(deps, lane, runDetailLane);
          const signal = new AbortController().signal;
          const before = await readRunPanel(deps, runId, signal);
          assert.ok(before.logs.rows?.some(row => row.kind === "observed"));
          assert.equal(before.logsPosition, timeline.highWaterMark());
          assert.equal(observed().length, 1);

          repository.pruneLogs({ timelineBefore: "2026-08-05" });
          logs.apply(captured.mutations.splice(0));
          assert.deepEqual(observed(), []);
          clock.advanceWall(2 * 24 * 60 * 60 * 1000);
          const peer = fixture.create(832);
          emitter.emit(runQueuedSpanEvent({ run: peer, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Peer run" }));
          logs.apply(captured.mutations.splice(0));

          const after = await readRunPanel(deps, runId, signal);
          assert.equal(after.logsPosition, timeline.highWaterMark());
          assert.notEqual(after.logsPosition, before.logsPosition);
          assert.deepEqual(after.logs.rows?.filter(row => row.kind === "observed"), []);
        } finally { await lane.close(); }
      } finally { timeline.close(); logs.close(); }
    } finally { await fixture.dispose(); }
  });

  it("refuses as the detail route would for a run authority does not hold", async () => {
    const current = await world();
    await assert.rejects(readRunPanel(depsOf(current), uuidOf(2), new AbortController().signal), /absent from canonical authority/u);
  });

  it("stops at an aborted signal", async () => {
    const current = await world();
    queuedEventOf(current, { seed: 1 });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(readRunPanel(depsOf(current), uuidOf(1), controller.signal), { name: "AbortError" });
  });
});
