import { z } from "zod";

export const WorkflowSourceSchema = z.enum(["served", "assistant-only", "hidden"]);
export const WorkflowSourcePolicySchema = z.record(z.string(), WorkflowSourceSchema);
export type WorkflowSource = z.infer<typeof WorkflowSourceSchema>;
export type WorkflowSourcePolicy = Readonly<z.infer<typeof WorkflowSourcePolicySchema>>;

export function servesWorkflowRuns(source: WorkflowSource | "unavailable" | undefined): boolean {
  return source === "served" || source === "assistant-only";
}

export class DashboardWorkflowSourceRefusedError extends Error {
  readonly name = "DashboardWorkflowSourceRefusedError";

  constructor(readonly workflowId: string, readonly value: unknown, expected = WorkflowSourceSchema.options.join(", ")) {
    super(`config/dashboard-workflow-sources.json: workflow ${workflowId} has source ${JSON.stringify(value)}; expected ${expected}`);
  }
}

export function parseDashboardWorkflowSources(configured: unknown, isAssistantOnly: (workflowId: string) => boolean): WorkflowSourcePolicy {
  const sources: Record<string, WorkflowSource> = {};
  for (const [workflowId, value] of Object.entries(z.record(z.string(), z.unknown()).parse(configured))) {
    const source = WorkflowSourceSchema.safeParse(value);
    if (!source.success) throw new DashboardWorkflowSourceRefusedError(workflowId, value);
    const assistantOnly = isAssistantOnly(workflowId);
    if (source.data !== "hidden" && (source.data === "assistant-only") !== assistantOnly) {
      throw new DashboardWorkflowSourceRefusedError(workflowId, value, assistantOnly ? '"assistant-only" or "hidden"' : '"served" or "hidden"');
    }
    sources[workflowId] = source.data;
  }
  return Object.freeze(sources);
}
