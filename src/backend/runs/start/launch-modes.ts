import type { LaunchModes } from "../../../models/dashboard/bootstrap.js";
import { descriptorRuntimeNodes, workflowDelegatedDescriptor, workflowDryRunSupport, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";

export function launchModes(descriptor: AnyWorkflowDescriptor): LaunchModes {
  const supportsDryRun = workflowDryRunSupport(descriptor).state === "supported";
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
      reasons.add(launch.reason);
      stops.add(launch.stopPoint);
    }
  }
  return reasons.size === 0 ? { state: "live", supportsDryRun }
    : { state: "preview-only", supportsDryRun: true, reason: [...reasons].join(" "), stopPoint: [...stops].join(" ") };
}

export function launchRefusal(descriptor: AnyWorkflowDescriptor, dryRun: boolean, delegated = false): string | undefined {
  const modes = launchModes(descriptor);
  if (modes.state === "unverified") return modes.reason;
  if (!dryRun) return modes.state === "preview-only" ? modes.reason : undefined;
  const support = workflowDryRunSupport(descriptor);
  if (support.state === "unsupported" && !(delegated && support.reason === "no-transaction-node")) {
    return "This workflow does not support a dry run.";
  }
  return undefined;
}
