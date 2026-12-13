import type {
  ExplorerNodeShapeWireSchema,
  ExplorerProseWireSchema,
  ExplorerEdgeWireSchema,
  ExplorerScenarioWireSchema,
} from "./explorer-node.js";
import type {
  SourcePathSchema,
  SourceLinkWireSchema,
  ExplorerUiLinkWireSchema,
  ExplorerTaskBindingWireSchema,
  ExplorerWriteSafetyWireSchema,
  ExplorerFieldRecordedWireSchema,
  ExplorerContractFieldWireSchema,
  ExplorerTaskWireSchema,
} from "./explorer-task.js";
import { z } from "zod";
import { FingerprintSchema, IsoInstantSchema } from "../../rules/identity/ids.js";
import { DashboardWireVersionSchema } from "./primitives.js";
import { ExplorerWorkflowWireSchema, type ExplorerWorkflowWire } from "./explorer-workflow.js";

export {
  ExplorerSubjectWireSchema, type ExplorerSubjectWire, ExplorerFreshnessLimitWireSchema,
  ExplorerFreshnessWireSchema, type ExplorerFreshnessWire, ExplorerProvenanceWireSchema,
  type ExplorerProvenanceWire,
} from "./explorer-task-policy.js";

function validateEdges(workflow: ExplorerWorkflowWire, index: number, context: z.RefinementCtx): void {
  const nodeIds = new Set(workflow.nodes.map(({ id }) => String(id)));
  if (nodeIds.size !== workflow.nodes.length) {
    context.addIssue({
      code: "custom",
      path: ["workflows", index, "nodes"],
      message: `${String(workflow.id)} repeats a node id`,
    });
  }
  for (const [edgeIndex, edge] of workflow.edges.entries()) {
    for (const [end, value] of [["from", edge.from], ["to", edge.to]] as const) {
      if (!nodeIds.has(String(value))) {
        context.addIssue({
          code: "custom",
          path: ["workflows", index, "edges", edgeIndex, end],
          message: `${String(workflow.id)} edge names unknown node ${String(value)}`,
        });
      }
    }
  }
}

export const WorkflowExplorerWireSchema = z.strictObject({
  wireVersion: DashboardWireVersionSchema,

  generatedAt: IsoInstantSchema,
  descriptorHash: FingerprintSchema,

  buildId: FingerprintSchema,
  workflows: z.array(ExplorerWorkflowWireSchema),
}).superRefine((wire, context) => {
  const ids = wire.workflows.map(({ id }) => String(id));
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: "custom", path: ["workflows"], message: "workflow identities must be unique" });
  }

  const compositions = new Set(
    wire.workflows.filter(({ role }) => role.kind === "composition").map(({ id }) => String(id)),
  );
  for (const [index, workflow] of wire.workflows.entries()) {
    if (workflow.role.kind === "chunk-harness" && !compositions.has(String(workflow.role.of))) {
      context.addIssue({
        code: "custom",
        path: ["workflows", index, "role", "of"],
        message: `${String(workflow.id)} is served as a chunk harness of ${String(workflow.role.of)}, `
          + "which this document does not carry as a composition",
      });
    }
    validateEdges(workflow, index, context);
  }
});
export type WorkflowExplorerWire = z.infer<typeof WorkflowExplorerWireSchema>;

export {
  SourcePathSchema,
  SourceLinkWireSchema,
  ExplorerUiLinkWireSchema,
  ExplorerTaskBindingWireSchema,
  ExplorerWriteSafetyWireSchema,
  ExplorerFieldRecordedWireSchema,
  ExplorerContractFieldWireSchema,
  ExplorerTaskWireSchema,
} from "./explorer-task.js";

export {
  ExplorerNodeShapeWireSchema,
  ExplorerProseWireSchema,
  ExplorerNodeWireSchema,
  type ExplorerNodeWire,
  ExplorerEdgeWireSchema,
  ExplorerScenarioWireSchema,
} from "./explorer-node.js";

export { ExplorerWorkflowWireSchema, type ExplorerWorkflowWire } from "./explorer-workflow.js";

export type SourcePath = z.infer<typeof SourcePathSchema>;
export type SourceLinkWire = z.infer<typeof SourceLinkWireSchema>;
export type ExplorerUiLinkWire = z.infer<typeof ExplorerUiLinkWireSchema>;
export type ExplorerTaskBindingWire = z.infer<typeof ExplorerTaskBindingWireSchema>;
export type ExplorerWriteSafetyWire = z.infer<typeof ExplorerWriteSafetyWireSchema>;
export type ExplorerFieldRecordedWire = z.infer<typeof ExplorerFieldRecordedWireSchema>;
export type ExplorerContractFieldWire = z.infer<typeof ExplorerContractFieldWireSchema>;
export type ExplorerTaskWire = z.infer<typeof ExplorerTaskWireSchema>;

export type ExplorerNodeShapeWire = z.infer<typeof ExplorerNodeShapeWireSchema>;
export type ExplorerProseWire = z.infer<typeof ExplorerProseWireSchema>;
export type ExplorerEdgeWire = z.infer<typeof ExplorerEdgeWireSchema>;
export type ExplorerScenarioWire = z.infer<typeof ExplorerScenarioWireSchema>;
