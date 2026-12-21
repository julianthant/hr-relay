import { RerunRefusedError } from "./rerun-source.js";
import { workflowDefinitionOf, type AnyWorkflowDefinition } from "../../../workflow-kit/workflow-definition.js";
import type { LaunchModes } from "../../../models/dashboard/bootstrap.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { descriptorRuntimeNodes, workflowDelegatedDescriptor, workflowDryRunSupport, type AnyWorkflowDescriptor, type WorkflowDryRunSupport } from "../../../workflow-kit/workflow.js";

function retainModeSkip(
  skip: AnyWorkflowDefinition["modeSkipsTransaction"],
  root: boolean,
  node: Extract<RuntimeFlowNode, { kind: "transaction" }>,
): AnyWorkflowDefinition["modeSkipsTransaction"] {
  if (skip !== undefined && (!root || skip.nodeId !== node.id || skip.commit !== node.commit.uses)) return undefined;
  return skip;
}

export function launchModes(descriptor: AnyWorkflowDescriptor): LaunchModes {
  const supportsDryRun = workflowDryRunSupport(descriptor).state === "supported";
  let skip = workflowDefinitionOf(descriptor)?.modeSkipsTransaction;
  const workflows = new Set([descriptor]);
  const reasons = new Set<string>();
  const stops = new Set<string>();
  for (const workflow of workflows) {
    for (const node of descriptorRuntimeNodes(workflow)) {
      if (node.kind === "child-run") workflows.add(workflowDelegatedDescriptor(workflow, node.target.id));
      if (node.kind !== "transaction") continue;
      const launch = node.commit.uses.launch;
      if (launch?.state === "live") continue;
      if (launch?.state !== "preview-only" || !supportsDryRun) {
        return { state: "unverified", supportsDryRun, reason: "Relay cannot verify a supported launch mode for this workflow." };
      }
      skip = retainModeSkip(skip, workflow === descriptor, node);
      reasons.add(launch.reason);
      stops.add(launch.stopPoint);
    }
  }
  return reasons.size === 0 ? { state: "live", supportsDryRun }
    : { state: "preview-only", supportsDryRun: true, reason: [...reasons].join(" "), stopPoint: [...stops].join(" "),
      ...(skip === undefined ? {} : { liveInputMode: skip.mode }) };
}

function unsupportedMessage(descriptor: AnyWorkflowDescriptor, support: Extract<WorkflowDryRunSupport, { state: "unsupported" }>): string {
  if (support.reason === "no-transaction-node") {
    return `${descriptor.id} has no transaction node, so a dry run would be indistinguishable from a real `
      + "run; start it for real or not at all";
  }
  if (support.reason === "descendant-declares-unsupported") {
    return `${descriptor.id} reaches ${support.workflowId} transaction node "${support.nodeId}", which declares dryRun:"unsupported"; start it for real or not at all`;
  }
  return `${descriptor.id} transaction node "${support.nodeId}" declares dryRun:"unsupported"; `
    + "start it for real or not at all";
}

type LaunchInputs = readonly unknown[] | (() => readonly unknown[]);

function matchesMode(inputs: readonly unknown[], mode: string): boolean {
  return inputs.length > 0 && inputs.every(input => typeof input === "object" && input !== null && "mode" in input && input.mode === mode);
}

type LaunchBlock = { code: "capability-unavailable" | "dry-run-unsupported"; message: string };

function launchBlock(descriptor: AnyWorkflowDescriptor, dryRun: boolean, inputs: LaunchInputs = [], delegated = false): LaunchBlock | undefined {
  const modes = launchModes(descriptor);
  if (modes.state === "unverified") return { code: "capability-unavailable", message: modes.reason };
  if (!dryRun) {
    if (modes.state === "live") return undefined;
    const values = typeof inputs === "function" ? inputs() : inputs;
    if (modes.liveInputMode !== undefined && matchesMode(values, modes.liveInputMode)) return undefined;
    return { code: "capability-unavailable", message: modes.reason };
  }
  const support = workflowDryRunSupport(descriptor);
  if (support.state === "unsupported" && !(delegated && support.reason === "no-transaction-node")) {
    return { code: "dry-run-unsupported", message: unsupportedMessage(descriptor, support) };
  }
  return undefined;
}

export function checkPlanLaunch(descriptor: AnyWorkflowDescriptor, dryRun: boolean, inputs: LaunchInputs, testSubject?: string): string | undefined {
  const block = launchBlock(descriptor, dryRun, inputs);
  if (block === undefined) return undefined;
  if (block.code === "dry-run-unsupported" && testSubject === undefined) return block.message;
  throw new RerunRefusedError("invalid-value", block.message);
}

export function launchRefusal(descriptor: AnyWorkflowDescriptor, dryRun: boolean, delegated = false, inputs: readonly unknown[] = []): string | undefined {
  return launchBlock(descriptor, dryRun, inputs, delegated)?.message;
}
