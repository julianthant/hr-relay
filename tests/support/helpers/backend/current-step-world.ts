import { buildRunDetail } from "../../../../src/backend/runs/queries/run-detail.js";
import type { DelegationWaitState } from "../../../../src/models/run/summary.js";
import type { SpanOutcomeWire } from "../../../../src/models/events/span-wire.js";
import { separationsDescriptor } from "../registered-workflows.js";
import { claimEventOf, taskEventsOf, uuidOf, type DashboardWorld } from "./dashboard-harness.js";
import { createLogFoldedProjectionWorld } from "./log-folded-world.js";

type Visit = readonly [node: string, outcome?: SpanOutcomeWire];

export type CurrentStepRun = Readonly<{
  visits: readonly Visit[];
  currentNodeId?: string;
  wait?: DelegationWaitState;
  cancelRequested?: true;
}>;

type ProjectionWorld = ReturnType<typeof createLogFoldedProjectionWorld>;

async function seedRun({ world, queuedEventOf, runRecordOf, CLAIM }: ProjectionWorld, run: CurrentStepRun) {
  const { visits, currentNodeId, wait, cancelRequested } = run;
  const descriptors = { resolve: () => separationsDescriptor };
  const seeded: DashboardWorld = await world({ descriptors });
  const { id: workflow } = separationsDescriptor, runId = uuidOf(1);
  queuedEventOf(seeded, { seed: 1, workflow, descriptor: separationsDescriptor });
  claimEventOf(seeded, 1);
  if (wait !== undefined) Object.assign(seeded.authority, { delegationWait: () => wait });
  const lifecycle = wait !== undefined ? { state: "queued" }
    : { state: "running", ...CLAIM, ...(currentNodeId === undefined ? {} : { currentNodeId }) };
  const record = runRecordOf({ seed: 1, workflow, descriptor: separationsDescriptor, lifecycle, claimGeneration: 1, version: 2 });
  seeded.authority.put(cancelRequested === undefined ? record : { ...record, cancelRequested });
  for (const [node, outcome] of visits) taskEventsOf(seeded, 1, node, outcome);
  const detail = buildRunDetail({ runReader: seeded.runReader, stateRoot: seeded.stateRoot, timeline: seeded.timeline,
    projection: seeded.projection, authority: seeded.authority, descriptors }, runId);
  return { detail, row: seeded.projection.queueSurface(runId) };
}

export function createCurrentStepWorld() {
  const projection = createLogFoldedProjectionWorld();
  return { serve: (run: CurrentStepRun) => seedRun(projection, run), cleanup: projection.cleanup };
}
