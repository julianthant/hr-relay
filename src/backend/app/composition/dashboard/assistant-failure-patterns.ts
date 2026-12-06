import { failurePatternInput, failurePatternResult, queryFailurePatterns, type FailurePatternInput } from "../../../runs/queries/failure-patterns.js";
import { defineLaneRead, type DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import { DESCRIPTORS } from "../../registries/workflow-registry.js";

export const failurePatternLane = defineLaneRead(import.meta.url, "assistant-failure-patterns", {
  lane: "search", priority: "background", sourceProof: "per-read", cache: false,
  tables: ["runs", "run_search", "run_failures"],
  args: failurePatternInput,
  chunks: ({ history, nowMs }, request) => queryFailurePatterns(history.dashboard, request, nowMs,
    workflow => DESCRIPTORS.find(descriptor => descriptor.id === workflow)),
});

export async function readAssistantFailurePatterns(lanes: Pick<DashboardReadLanes, "read">, input: FailurePatternInput, signal: AbortSignal) {
  const reply = await lanes.read(failurePatternLane, failurePatternInput.parse(input), { signal });
  return failurePatternResult.parse(JSON.parse(reply.body));
}
