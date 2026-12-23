import { z } from "zod";
import { ASSISTANT_START_ROWS_MAX } from "../../../../models/dashboard/assistant.js";
import { referenceSchema, type AssistantPlugin } from "../plugin.js";

export const AssistantSessionOutputSchema = z.strictObject({ runs: z.array(referenceSchema("R")).min(1).max(ASSISTANT_START_ROWS_MAX) });
export const SeparationsCrossCheckArguments = z.strictObject({
  workflow: z.literal("separations-cross-check"), entries: z.tuple([referenceSchema("S")]),
});
export const WorksheetCheckArguments = SeparationsCrossCheckArguments.extend({ workflow: z.literal("worksheet-check") });

export function sessionsPlugin(): AssistantPlugin {
  const parameters = z.strictObject({ workflow: z.string().min(1).max(80), entries: z.array(z.string().min(1).max(400)).min(1).max(ASSISTANT_START_ROWS_MAX) });
  return { domain: "sessions", tools: [{
    kind: "session", tier: "session", name: "start_session",
    description: "Start 1–20 lines for a read-only workflow without approval. See describe_workflow for input format. Copy references exactly. Relay shows the started runs as links under your reply, so do not list them. Workflows that save need propose_workflow_start, except dry runs in Full access.",
    parameters, output: AssistantSessionOutputSchema, privacy: [],
    request(value, context) {
      const { workflow, entries } = parameters.parse(value);
      return { workflowId: workflow, entries: entries.map(entry => context.references.expandArgument(entry, ["E", "P", "X"])) };
    },
  }] };
}
