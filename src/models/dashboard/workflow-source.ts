import { z } from "zod";

export const WorkflowSourceSchema = z.enum(["served", "assistant-only", "hidden"]);
export const WorkflowSourcePolicySchema = z.record(z.string(), WorkflowSourceSchema);
export type WorkflowSource = z.infer<typeof WorkflowSourceSchema>;
export type WorkflowSourcePolicy = Readonly<z.infer<typeof WorkflowSourcePolicySchema>>;

export function servesWorkflowRuns(source: WorkflowSource | undefined): boolean {
  return source === "served" || source === "assistant-only";
}
