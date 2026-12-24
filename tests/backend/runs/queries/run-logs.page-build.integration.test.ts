import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { dataOriginViewsOf } from "../../../../src/backend/app/composition/dashboard/run-detail-descriptors.js";
import { buildRunLogsSection, buildRunLogsWhole } from "../../../../src/backend/runs/queries/run-logs.js";
import { LogRowWireSchema } from "../../../../src/models/dashboard/run-detail/logs.js";
import { createRunQueueProjectionTestWorld } from "../../../support/helpers/backend/run-queue-projection-world.js";
import { uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { personLookupModule } from "../../../support/helpers/registered-workflows.js";

const { world, queuedEventOf, cleanup } = createRunQueueProjectionTestWorld();
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

const TASK_ID = "workflow:person-lookup/read-active-status";
const STATUSES = ["active", "on leave", "retired"];

async function observedRun() {
  const w = await world();
  queuedEventOf(w, { seed: 91, descriptor: personLookupModule.descriptor });
  const run = w.authority.records.get(uuidOf(91));
  assert.ok(run);
  const at = w.clock.now().toISOString();
  const { runId, traceId } = run.envelope;
  for (const status of STATUSES) {
    w.writer.emit({ t: "data.observed", ts: at, observedAt: at, workflow: "person-lookup", runId, attempt: 1, traceId,
      spanPath: `${traceId}/active-status#1`, nodeId: "active-status", taskId: TASK_ID,
      points: [{ direction: "read", field: "record", values: [{ key: "record", state: "allowed", classification: "safe-diagnostic",
        transform: "allow", value: { status, internalKey: "undeclared value" } }] }] });
  }
  w.projection.ingestFromTimeline();
  let projections = 0;
  const statusField = {
    label: "Status",
    fieldPath: "record.status",
    get kind() {
      projections += 1;
      return "output" as const;
    },
  };
  const depsWith = (step: string) => ({ runReader: w.runReader, timeline: w.timeline, stateRoot: w.stateRoot, projection: w.projection, authority: w.authority,
    descriptors: { resolve: () => ({ dataOrigins: dataOriginViewsOf(personLookupModule)
      .map(origin => origin.taskId === TASK_ID ? { ...origin, step, operatorFields: [statusField] } : origin) }) } });
  return { run, depsWith, projections: () => projections };
}

type Deps = ReturnType<Awaited<ReturnType<typeof observedRun>>["depsWith"]>;
type Run = Awaited<ReturnType<typeof observedRun>>["run"];

it.each([
  ["first page", (deps: Deps, run: Run) => buildRunLogsSection(deps, run.envelope.runId, undefined, { authority: run })],
  ["whole panel", (deps: Deps, run: Run) => buildRunLogsWhole(deps, run.envelope.runId, undefined, run)],
] as const)("projects each observation once and validates each row once for the %s", async (_name, build) => {
  const f = await observedRun();
  const validated = vi.spyOn(LogRowWireSchema._zod, "run");
  const section = build(f.depsWith("Check status"), f.run);
  assert.ok(section.section === "logs");
  const observed = (section.payload.rows ?? []).filter(row => row.kind === "observed");
  assert.deepEqual(observed.map(row => row.displayFields?.map(field => "value" in field ? field.value : "unread")), STATUSES.map(status => [status]));
  assert.doesNotMatch(JSON.stringify(section), /undeclared value/u);
  assert.equal(f.projections(), STATUSES.length);
  assert.equal(validated.mock.calls.length, section.payload.rows?.length);
  assert.throws(() => build(f.depsWith(""), f.run), /producer/u);
});
