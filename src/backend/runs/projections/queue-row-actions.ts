
import {
  ActionDescriptorWireSchema,
  type ActionDescriptorWire,
} from "../../../models/dashboard/actions.js";
import {
  TERMINAL_QUEUE_STATUSES,
  type QueueRecordMembers,
  type QueueSurfaceWire,
} from "../../../models/dashboard/projection.js";
import type {
  ActionConditionRule,
  WorkflowActionId,
  WorkflowActionPolicy,
} from "../../../models/workflow/presentation.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";

type QueueStatus = QueueSurfaceWire["status"];

export function hasUnresolvedWrite(intents: readonly Pick<WriteIntentRecord, "status">[]): boolean {
  return intents.some(intent => intent.status === "attempting" || intent.status === "parked");
}

export interface QueueRowActionFacts {
  readonly queuedCheck?: boolean;
  readonly pauseControl?: QueueSurfaceWire["pauseControl"];
  readonly status: QueueStatus;
  readonly interrupted?: boolean;
  readonly launchRetry?: boolean;
  readonly cancelled?: boolean;
  readonly rowRevision: number;
  readonly dryRun: boolean;
  readonly isChild: boolean;
  readonly damaged?: boolean;
  readonly recordMembers?: QueueRecordMembers | undefined;
  readonly parkedWrite: boolean;
  readonly unresolvedWrite?: boolean;
  readonly writeInFlight?: boolean;
  readonly memberCount: number;

  readonly isMember: boolean;

  readonly named: boolean;
  readonly hasReviewPanel: boolean;
  readonly batchMemberRetryAvailable?: boolean;
  readonly aggregateMemberRetryAvailable?: boolean;
}

type ServedCommand = "cancel" | "bump" | "rename" | "delete";


const KERNEL_ADMITS: Readonly<Record<ServedCommand, (facts: QueueRowActionFacts) => boolean>> = {
  cancel: (facts) => !facts.damaged && !TERMINAL_QUEUE_STATUSES.has(facts.status)
    && !facts.recordMembers?.members.some(member => member.kind === "record" && member.filing?.state === "damaged"),

  bump: (facts) => facts.status === "queued" && !facts.queuedCheck,

  rename: (facts) => !facts.isMember && !facts.queuedCheck,

  delete: (facts) => TERMINAL_QUEUE_STATUSES.has(facts.status) && !facts.isChild && facts.unresolvedWrite !== true,
};

function conditionHolds(rule: ActionConditionRule, facts: QueueRowActionFacts): boolean {
  switch (rule.requires) {
    case "gate-open": return facts.status === "awaiting-approval";
    case "write-parked": return facts.parkedWrite;
    case "failed": return facts.status === "failed";
    case "terminal": return TERMINAL_QUEUE_STATUSES.has(facts.status);
    case "has-review-panel": return facts.hasReviewPanel;
  }
}


function policyEnables(
  policy: WorkflowActionPolicy,
  action: WorkflowActionId,
  facts: QueueRowActionFacts,
): boolean {
  if (!policy.enabled.includes(action)) return false;
  return (policy.conditions ?? [])
    .filter((rule) => rule.action === action)
    .every((rule) => conditionHolds(rule, facts));
}


function placementOf(command: ServedCommand): ActionDescriptorWire["placement"] {

  if (command === "rename") return ["menu"];
  return ["footer", "menu"];
}

function cancelBody(facts: QueueRowActionFacts): string {
  const scope = facts.memberCount > 0 ? `Cancels the group and its ${String(facts.memberCount)} delegated members. ` : "";
  if (facts.parkedWrite) return `${scope}This run will end. You can still answer the save question in Logs.`;
  return `${scope}Final: a cancelled run is never resumed.`;
}

function describe(command: ServedCommand, facts: QueueRowActionFacts): unknown {
  const placement = placementOf(command);
  const base = { command, expectedVersion: facts.rowRevision, kind: "command", placement } as const;
  switch (command) {
    case "cancel":
      return {
        ...base,
        key: facts.memberCount > 0 ? "cancel-tree" : "cancel",
        label: facts.memberCount > 0 ? "Cancel group" : "Cancel run",
        intent: "destructive",
        icon: "cancel",
        confirm: {
          title: facts.memberCount > 0 ? "Cancel this group" : "Cancel this run",
          body: cancelBody(facts),
          confirmLabel: facts.memberCount > 0 ? "Cancel the group" : "Cancel the run",
          tone: "destructive",
        },
      };
    case "bump":

      return { ...base, key: "bump", label: "Run next", intent: "neutral", icon: "bump" };
    case "delete":
      return {
        ...base,
        key: "delete",
        label: facts.memberCount > 0 ? "Delete group" : "Delete run",
        intent: "destructive",
        icon: "delete",
        confirm: {
          title: facts.memberCount > 0 ? "Delete this group" : "Delete this run",
          confirmLabel: "Delete",
          tone: "destructive",
        },
      };
    case "rename":
      return {
        ...base,
        key: "rename",
        label: facts.named ? "Rename run…" : "Name this run…",
        intent: "neutral",
        icon: "rename",
      };
  }
}


const SERVED_ORDER: readonly ServedCommand[] = ["bump", "cancel", "rename", "delete"];


function launchRetryActions(policy: WorkflowActionPolicy, facts: QueueRowActionFacts) {
  if (facts.status === "interrupted" && !facts.isChild && !facts.damaged && !facts.writeInFlight && policyEnables(policy, "retry", facts)) {
    return [ActionDescriptorWireSchema.parse({ key: "retry-launch", label: "Retry", kind: "command", command: "retry",
      expectedVersion: facts.rowRevision, intent: "primary", icon: "retry", placement: ["footer", "menu"] })];
  }
  return [];
}

function retryActions(policy: WorkflowActionPolicy, facts: QueueRowActionFacts) {
  if (facts.unresolvedWrite === true) return [];
  if (facts.launchRetry) return launchRetryActions(policy, facts);
  const memberRetry = facts.aggregateMemberRetryAvailable === true && facts.status === "failed" && facts.isChild && !facts.parkedWrite
    && policyEnables(policy, "retry", facts)
    ? [ActionDescriptorWireSchema.parse({ key: "retry-member", label: "Retry failed member", kind: "command", command: "retry",
      expectedVersion: facts.rowRevision, intent: "primary", icon: "retry", placement: ["footer", "menu"] })] : [];
  const retry = facts.batchMemberRetryAvailable === true && facts.status === "failed" && !facts.isChild && !facts.parkedWrite
    && policyEnables(policy, "retry", facts)
    ? [ActionDescriptorWireSchema.parse({ key: "retry-batch-member", label: "Retry", kind: "command", command: "retry",
      expectedVersion: facts.rowRevision, intent: "neutral", icon: "retry", placement: ["banner"] })] : [];
  return [...memberRetry, ...retry];
}

function rerunActions(policy: WorkflowActionPolicy, facts: QueueRowActionFacts) {
  return !facts.isChild && !facts.parkedWrite && !facts.writeInFlight
    && (facts.interrupted || ["done", "failed", "partial"].includes(facts.status) || facts.status === "cancelled" && facts.cancelled === true)
    && (policyEnables(policy, "retry", facts) || policyEnables(policy, "restart", facts))
    ? [ActionDescriptorWireSchema.parse({ key: "rerun", label: "Rerun", kind: "navigation",
      navigate: { kind: "rerun", expectedVersion: facts.rowRevision },
      intent: "primary", icon: "retry", placement: ["footer", "menu", "data"] })] : [];
}

export function queueRowActions(
  policy: WorkflowActionPolicy | undefined,
  facts: QueueRowActionFacts,
): ActionDescriptorWire[] {
  if (policy === undefined) return [];
  const retries = retryActions(policy, facts);
  const rerun = rerunActions(policy, facts);
  const pause = facts.pauseControl?.command;
  const pauseActions = pause === undefined ? [] : [ActionDescriptorWireSchema.parse({
    key: pause, kind: "command", command: pause, expectedVersion: facts.pauseControl?.expectedVersion,
    label: pause === "pause" ? "Pause" : "Resume", intent: "neutral", icon: pause, placement: ["footer"],
  })];
  return [...pauseActions, ...retries, ...rerun, ...SERVED_ORDER
    .filter((command) => policyEnables(policy, command, facts) && KERNEL_ADMITS[command](facts))
    .map((command) => ActionDescriptorWireSchema.parse(describe(command, facts)))];
}
