import { bindWorkflowDelegationTargets, descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../workflow.js";
import { assertRowSelection } from "./row-selection.js";

export function bindRegisteredWorkflows(all: ReadonlyMap<string, AnyWorkflowDescriptor>) {
  const children = new Map([...all].map(([id, descriptor]) => [id,
    descriptorRuntimeNodes(descriptor).flatMap(node => node.kind === "child-run" ? [String(node.target.id)] : []),
  ]));
  bindWorkflowDelegationTargets([...all.values()]);
  for (const descriptor of all.values()) assertRowSelection(descriptor);
  return children;
}
