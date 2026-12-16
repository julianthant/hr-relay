import { afterEach, expect, it } from "vitest";
import { createRunDetailView } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { openLogDatabases } from "../../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { prepareReadLaneStart, readLaneLogSources } from "../../../../../src/backend/storage/sqlite/read-lane-admission.js";
import type { ModelFrame } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { createModelReplica } from "../../../../../src/backend/storage/sqlite/read-model/model-replica.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { trustWorld } from "../../../../support/helpers/backend/trust-authority-fixture.js";
import { captureLogs } from "../../../../support/helpers/storage/captured-logs.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function storedRuns(logged: number | undefined) {
  const fixture = await trustWorld();
  cleanups.push(() => fixture.dispose());
  const { database, profile, world: { clock } } = fixture;
  const logs = openLogDatabases(profile.path, profile.stateRoot);
  cleanups.push(() => { logs.close(); });
  const captured = captureLogs(database);
  const ids = [830, 831, 832, 833, 834, 835, 836, 837, 838].map(seed => {
    const run = fixture.create(seed);
    if (seed === logged) {
      createTimelineEmitter({ repository: database.authority.timelineEvents, clock })
        .emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Fixture run" }));
    }
    fixture.cancel(run, seed + 100);
    return { seed, id: run.envelope.runId };
  });
  logs.apply(captured.mutations.splice(0));
  const start = prepareReadLaneStart(profile.admission, database, "navigation");
  const sources = readLaneLogSources(start, 500, resource => { cleanups.push(() => { resource.close(); }); });
  const timeline = sources.timeline();
  const checked: string[] = [], rendered: string[] = [], frames: ModelFrame[] = [];
  const runView = createRunDetailView({ start, native: database, history: database, logs: { ...sources, timeline: () => ({ ...timeline, page(request) {
    const { runId, limit } = request;
    if (runId !== undefined) (limit === 51 ? checked : rendered).push(runId);
    return timeline.page(request);
  } }) } });
  const replica = createModelReplica({ database, history: database, runView, emit: frame => { frames.push(frame); } });
  for (let index = 0; index < 20; index++) if (!replica.step()) break;
  const published = frames.length;
  let stages = 0;
  while (stages < 50 && replica.warm() !== "done") stages++;
  return { checked, rendered, warmed: frames.length - published, loggedId: ids.find(({ seed }) => seed === logged)?.id };
}

it("renders the one stored run that has a log after passing more than three without one", async () => {
  const { checked, rendered, warmed, loggedId } = await storedRuns(834);
  expect(checked).toHaveLength(5);
  expect(checked.at(-1)).toBe(loggedId);
  expect(rendered.length).toBeGreaterThan(0);
  expect([...new Set(rendered)]).toEqual([loggedId]);
  expect(warmed).toBe(0);
});

it("checks every stored run once and renders none when no run has a log", async () => {
  const { checked, rendered, warmed } = await storedRuns(undefined);
  expect(new Set(checked).size).toBe(9);
  expect(checked).toHaveLength(9);
  expect(rendered).toEqual([]);
  expect(warmed).toBe(0);
});
