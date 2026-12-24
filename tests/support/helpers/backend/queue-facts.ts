import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { appendRunStateFact, RunStateFactSchema, type StoredQueueFact } from "../../../../src/backend/storage/sqlite/run-state-facts.js";
import { instantOffsetOf, type DashboardWorld } from "./dashboard-harness.js";

export function recordQueueFacts(world: DashboardWorld, runId: string, queueFacts: readonly StoredQueueFact[], attempt = 1): void {
  using raw = new DatabaseSync(join(world.stateRoot, "state.db"));
  appendRunStateFact(raw, runId, RunStateFactSchema.parse({ kind: "step-finished", attempt, execution: `queue-facts/${String(attempt)}`,
    at: instantOffsetOf(0, 1_000), outcome: "done", notRunReason: null, queueFacts }));
}
