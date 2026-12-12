import type { CommandResult, DashboardCommandRequest } from "../../../rules/commands/commands.js";

type AffectedTarget = Extract<CommandResult, { affectedTargets: unknown }>["affectedTargets"][number];
type CommandOf<Family extends DashboardCommandRequest["family"]> = Extract<DashboardCommandRequest, { family: Family }>;

const TREE_COMMANDS: readonly string[] = ["cancel", "delete", "retry", "resume"];

function gateTargetMatches(target: AffectedTarget, { runId, gateId }: Readonly<{ runId: string; gateId: string }>): boolean {
  return target.family === "gate" && target.runId === runId && target.gateId === gateId || target.family === "run" && target.runId === runId;
}

function runTargetMatches(command: CommandOf<"run">, target: AffectedTarget): boolean {
  return command.type === "resolve-workbook-reference-row" ? gateTargetMatches(target, command.target)
    : target.family === "run" && (target.runId === command.target.runId || TREE_COMMANDS.includes(command.type));
}

function startTargetMatches({ target: expected }: CommandOf<"start">, target: AffectedTarget): boolean {
  return target.family === "run" || target.family === "start" && target.workflowId === expected.workflowId
    && target.startPlanId === expected.startPlanId && target.expectedVersion === expected.expectedVersion;
}

function workerTargetMatches(command: CommandOf<"worker-browser">, target: AffectedTarget): boolean {
  switch (command.type) {
    case "check-parked-write": return target.family === "worker-browser" && target.workerId === command.target.workerId
      || target.family === "run" && target.runId === command.target.runId;
    case "remove-worker": return target.family === "worker-browser" && target.workerId === command.target.workerId
      || target.family === "worker-pool" && target.workflowId === command.target.workflowId;
    case "plan-worker-count": return target.family === "worker-browser"
      || target.family === "worker-pool" && target.workflowId === command.target.workflowId;
    case "spawn-worker": return target.family === "worker-browser" && target.workerId === command.payload.workerId;
    default: return target.family === "worker-browser" && target.workerId === command.target.workerId;
  }
}

function notificationTargetMatches({ target: expected }: CommandOf<"notification">, target: AffectedTarget): boolean {
  if (target.family !== "notification") return false;
  return "members" in expected ? expected.members.some(member => member.notificationId === target.notificationId) : target.notificationId === expected.notificationId;
}

function preferenceTargetMatches({ target: expected }: CommandOf<"assistant-model-preference">, target: AffectedTarget): boolean {
  return target.family === "assistant-model-preference" && target.profileId === expected.profileId && target.revision === expected.expectedRevision + 1;
}

function intakeTargetMatches(command: CommandOf<"intake">, target: AffectedTarget): boolean {
  return target.family === "intake" && target.intakeSessionId === command.target.intakeSessionId
    || command.type === "enqueue-intake-manifest" && target.family === "run";
}

function failureTargetMatches({ target: expected }: CommandOf<"failure-resolution">, target: AffectedTarget): boolean {
  return target.family === "failure-resolution" && target.runId === expected.runId && target.failureId === expected.failureId;
}

function reviewTargetMatches(command: CommandOf<"ocr-review">, target: AffectedTarget): boolean {
  return (target.family === "ocr-review" || target.family === "run") && target.runId === command.target.runId;
}

function settingsTargetMatches(command: CommandOf<"settings">, target: AffectedTarget): boolean {
  return target.family === (command.type === "apply-settings" ? "settings" : "protected-settings");
}

function targetMatches(command: DashboardCommandRequest, target: AffectedTarget): boolean {
  switch (command.family) {
    case "ocr-review": return reviewTargetMatches(command, target);
    case "application": return target.family === "application" && target.runtimeGeneration === command.target.runtimeGeneration;
    case "assistant-model-preference": return preferenceTargetMatches(command, target);
    case "run": return runTargetMatches(command, target);
    case "gate": return gateTargetMatches(target, command.target);
    case "start": return startTargetMatches(command, target);
    case "intake": return intakeTargetMatches(command, target);
    case "worker-browser": return workerTargetMatches(command, target);
    case "settings": return settingsTargetMatches(command, target);
    case "notification": return notificationTargetMatches(command, target);
    case "workflow-batch": return target.family === "workflow-batch" && target.batchId === command.target.batchId;
    case "failure-resolution": return failureTargetMatches(command, target);
  }
}

function anchors(command: DashboardCommandRequest, target: AffectedTarget): boolean {
  switch (command.family) {
    case "ocr-review": return target.family === "ocr-review" && target.runId === command.target.runId;
    case "run": return target.family === "run" && target.runId === command.target.runId;
    case "gate": case "start": case "intake": return target.family === command.family;
    case "worker-browser": return command.type !== "plan-worker-count" || target.family === "worker-pool";
    default: return true;
  }
}

function countMatches(command: DashboardCommandRequest, count: number): boolean {
  if (command.type === "resolve-workbook-reference-row" || command.type === "check-parked-write") return count === 2;
  return command.family !== "notification" || !("members" in command.target) || count === command.target.matchingCount;
}

export function affectedTargetsMatch(command: DashboardCommandRequest, targets: readonly AffectedTarget[]): boolean {
  const emptyCollection = command.family === "notification" && "members" in command.target && command.target.matchingCount === 0;
  return countMatches(command, targets.length) && targets.every(target => targetMatches(command, target))
    && (emptyCollection || targets.some(target => anchors(command, target)))
    && new Set(targets.map(target => JSON.stringify(target))).size === targets.length;
}
