import type { DependencyRecord } from "../../../rules/workflow/dependencies.js";

type MemberDependencyState = DependencyRecord["state"];

const transitions: Readonly<Record<MemberDependencyState, readonly MemberDependencyState[]>> = {
  active: ["satisfied", "failed", "cancelled"],
  satisfied: [],
  failed: ["active"],
  cancelled: ["active"],
};

export function canTransitionMemberDependency(from: MemberDependencyState, to: MemberDependencyState): boolean {
  return transitions[from].includes(to);
}
