import { runtimeNodeLabel, type workflowProjections } from "../../../workflow-kit/workflow.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { ContractFieldPathSchema } from "../../../models/task/task-contract.js";
import type { ExplorerEdgeWire, ExplorerNodeShapeWire, ExplorerNodeWire, ExplorerProseWire } from "../../../models/dashboard/explorer.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { DetailDisplayKindSchema } from "../../../models/workflow/presentation-vocabulary.js";
import { nodeTasks } from "./explorer-tasks.js";

export function nodeShape(node: RuntimeFlowNode): ExplorerNodeShapeWire {
  switch (node.kind) {
    case "task":
      return {
        kind: "task",
        replay: node.replay,
        ...(node.when === undefined ? {} : { condition: node.when }),
        ...(node.dryRun === undefined ? {} : { dryRun: node.dryRun }),
      };
    case "transaction":
      return {
        kind: "transaction",
        dryRun: node.dryRun,
        probePolicy: node.probePolicy,
        probeToFenceMaxMs: node.probeToFenceMaxMs,
        leaseScope: node.leaseScope,
        retryBeforeFence: node.retryBeforeFence !== undefined,
      };
    case "branch":
      return { kind: "branch",
        cases: Object.entries(node.cases).map(([name, nodes]) => ({ name, nodes: [...nodes] })),
      };
    case "parallel":
      return { kind: "parallel",
        join: node.join,
        branches: node.branches.map((branch) => ({ id: branch.id, nodes: [...branch.nodes] })),
      };
    case "child-run":
      return {
        kind: "child-run",
        edgeId: String(node.edgeId),
        targetWorkflowId: node.target.id,
        cardinality: node.cardinality,
        await: node.await,
        join: node.join,
        onChildFailed: node.policy.onChildFailed,
        cascadeCancel: node.policy.cascadeCancel,
        afterChildRetry: node.policy.afterChildRetry,
        visibility: node.policy.visibility,
      };
    case "gate":
      return {
        kind: "gate",
        resolvedBy: node.resolvedBy,
        ...(node.resolvedBy !== "operator" || node.when === undefined ? {} : { condition: node.when }),
        ...(node.statusKey === undefined ? {} : { statusKey: node.statusKey }),
      };
  }
}

const nodeLabel = runtimeNodeLabel;

export function edgesOf(nodes: readonly RuntimeFlowNode[]): readonly ExplorerEdgeWire[] {
  const edges: ExplorerEdgeWire[] = [];
  const append = (node: RuntimeFlowNode, targets: readonly ExplorerEdgeWire["to"][], kind: "branch-case" | "parallel-branch", label: string) => {
    for (const target of targets) edges.push({ from: node.id, to: target, kind, label });
  };
  for (const node of nodes) {
    for (const upstream of node.dependsOn) {
      edges.push({ from: upstream, to: node.id, kind: "depends-on" });
    }
    if (node.kind === "branch") {
      for (const [name, targets] of Object.entries(node.cases)) {
        append(node, targets, "branch-case", name);
      }
    }
    if (node.kind === "parallel") {
      for (const branch of node.branches) {
        append(node, branch.nodes, "parallel-branch", branch.id);
      }
    }
  }
  return edges;
}

export function proseWire(
  text: string | undefined,
  subject: string,
  source: string,
): ExplorerProseWire {
  return text === undefined || text.length === 0
    ? { state: "absent", reason: `${subject} declares no prose; author it in ${source}` }
    : { state: "authored", text };
}

export function projectNodes(descriptor: AnyWorkflowDescriptor, projections: ReturnType<typeof workflowProjections>,
  descriptorPath: string, context: Parameters<typeof nodeTasks>[1]) {
  const workflowId = String(descriptor.id);
  const coverageByNode = new Map<string, ExplorerNodeWire["coveragePoints"][number][]>();
  for (const point of projections.coveragePoints) {
    const list = coverageByNode.get(String(point.nodeId)) ?? [];
    list.push({ id: point.id, kind: point.kind, detail: point.detail });
    coverageByNode.set(String(point.nodeId), list);
  }

  const editable = descriptor.capabilities?.editData;
  const editDataFields = typeof editable === "object" ? editable.fields : [];
  const purposeByNode = new Map([
    ...descriptor.timeline.flatMap((group) => group.description === undefined ? [] : group.nodes.map((member) => [String(member.id), group.description] as const)),
    ...descriptor.nodePurposes.map((entry) => [String(entry.nodeId), entry.purpose] as const),
  ]);

  return (node: RuntimeFlowNode): ExplorerNodeWire => ({
    id: node.id,
    label: nodeLabel(node),
    purpose: proseWire(
      purposeByNode.get(String(node.id)),
      `${workflowId} node ${String(node.id)}`,
      `${descriptorPath}'s \`nodePurposes\` or its timeline group's \`description\``,
    ),
    dependsOn: [...node.dependsOn],
    shape: nodeShape(node),
    tasks: nodeTasks(node, context),
    details: descriptor.details
      .flatMap((detail) => "nodeId" in detail.source && detail.source.nodeId === String(node.id) ? [{
        key: detail.key,
        label: detail.label,
        fieldPath: ContractFieldPathSchema.parse(detail.source.fieldPath),
        display: DetailDisplayKindSchema.parse(detail.display),
      }] : []),
    editableFields: editDataFields
      .filter((field) => field.nodeId === String(node.id))
      .map((field) => ({
        fieldPath: ContractFieldPathSchema.parse(field.fieldPath),
        label: field.label,
      })),
    coveragePoints: coverageByNode.get(String(node.id)) ?? [],
  });
}
