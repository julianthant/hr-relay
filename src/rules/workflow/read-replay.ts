import type { AnyTaskContract } from "../../models/task/task-contract.js";
import type { RetryPolicy } from "../../models/sessions/session.js";
import type { RuntimeFlowNode } from "../../models/workflow/graph.js";
import { RetryPolicySchema } from "../../models/sessions/session.js";
import { CrmReadOnboardingDates } from "../../models/systems/crm/read-onboarding-dates.js";
import { CrmReadOnboardingRecord } from "../../models/systems/crm/read-onboarding-record.js";
import { UcpathReadJobSummary } from "../../models/systems/ucpath/read-job-summary.js";
import { SearchPersonOrgAssignments, SearchPersonOrg } from "../../models/systems/ucpath/search-person-org.js";

export const PREREQUISITE_READ_RETRY = Object.freeze(RetryPolicySchema.parse({ attempts: 2, backoffMs: 2_000, retryOn: "transient" }));
const policies = Object.freeze([
  CrmReadOnboardingDates, CrmReadOnboardingRecord, UcpathReadJobSummary, SearchPersonOrgAssignments, SearchPersonOrg,
].map(contract => Object.freeze({ contract, retry: PREREQUISITE_READ_RETRY })));

export function retryingReadPolicies(): readonly Readonly<{ contract: AnyTaskContract; retry: RetryPolicy }>[] {
  return policies;
}

export function behindSettledWork(nodes: readonly RuntimeFlowNode[], startIndex: number) {
  return nodes.slice(0, startIndex).some(node => node.kind === "transaction" || node.kind === "child-run" || node.kind === "branch");
}

export function refreshDependency(node: Extract<RuntimeFlowNode, { kind: "task" }>, expired: boolean, refreshed: ReadonlySet<string>) {
  return node.replay === "always-rerun" || expired || node.dependsOn.some(id => refreshed.has(id));
}

export function readsForNextSave(nodes: readonly RuntimeFlowNode[], startIndex: number | undefined, asserted: (id: string) => boolean) {
  const needed = new Set<string>(nodes.slice(startIndex).flatMap(node => node.dependsOn));
  for (const node of nodes.slice(0, startIndex).toReversed()) {
    const settled = node.kind === "transaction" || node.kind === "child-run" || asserted(node.id);
    if (needed.has(node.id) && !settled) node.dependsOn.forEach(id => needed.add(id));
  }
  return needed;
}
