import { RunStateFactSchema, type StoredQueueFact } from "../../../../src/backend/storage/sqlite/run-state-facts.js";
import { instantOffsetOf, type DashboardWorld } from "./dashboard-harness.js";

export function recordQueueFacts(world: DashboardWorld, runId: string, queueFacts: readonly StoredQueueFact[], attempt = 1): void {
  world.appendStateFact(runId, RunStateFactSchema.parse({ kind: "step-finished", attempt, execution: "trace/active-status#1",
    at: instantOffsetOf(0, 1_000), outcome: "done", notRunReason: null, queueFacts }));
}
