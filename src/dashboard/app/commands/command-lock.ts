import { deriveBulkChildCommand } from "../../../rules/commands/command-groups.js";
import type { DashboardCommandRequest } from "../../../rules/commands/commands.js";
import type { RetainedCommandRequest } from "./command-executor.js";

type CommandOf<Family extends DashboardCommandRequest["family"]> = Extract<DashboardCommandRequest, { family: Family }>;

function workerIdentity(request: CommandOf<"worker-browser">): readonly unknown[] {
  if (request.type === "remove-worker") return [request.target.workerId];
  return "workflowId" in request.target ? [request.target.workflowId] : [request.target.workerId];
}

function notificationIdentity(request: CommandOf<"notification">): readonly unknown[] {
  return "members" in request.target ? ["collection", request.target.actorId] : [request.target.notificationId, request.target.actorId];
}

function targetIdentity(request: DashboardCommandRequest): readonly unknown[] {
  switch (request.family) {
    case "ocr-review": return [request.target.runId];
    case "application": return [request.target.runtimeGeneration];
    case "assistant-model-preference": return [request.target.profileId];
    case "run": return [request.target.runId];
    case "gate": return [request.target.runId, request.target.gateId];
    case "start": return [request.target.workflowId, request.target.startPlanId];
    case "intake": return [request.target.intakeSessionId];
    case "worker-browser": return workerIdentity(request);
    case "settings": return [];
    case "notification": return notificationIdentity(request);
    case "workflow-batch": return [request.target.batchId];
    case "failure-resolution": return [request.target.runId, request.target.failureId];
  }
}

export function lockKey(request: DashboardCommandRequest): string {
  return JSON.stringify([request.family, request.type, ...targetIdentity(request)]);
}

export function commandsOf(request: RetainedCommandRequest): readonly DashboardCommandRequest[] {
  return "targets" in request ? request.targets.map(target => deriveBulkChildCommand(request, target)) : [request];
}
