import { createErrorCatalogFailure,ERROR_CATALOG,ErrorCatalogCodeSchema,formatErrorCatalogFailure,type ErrorCatalogCode,type ErrorCatalogMessage } from "../../../models/failures/error-catalog.js";
import { bulkChildEffect,commandResultEffect } from "../../../rules/commands/command-lifecycle.js";
import type { BulkRunCommandOutcome,CommandResult,DashboardCommandRequest } from "../../../rules/commands/commands.js";
import { CommandOutcomeInvalidError,uncertainOutcome } from "./command-outcome.js";
import type { CommandOutcome } from "./command-executor.js";

type FeedbackCode = "COMMAND_REFUSED" | "COMMAND_CONFLICT" | "COMMAND_CONFIRMATION_REQUIRED" | "COMMAND_READBACK_MISMATCH" | "COMMAND_DISPATCH_FAILED"
  | "DASHBOARD_AUTHORITY_REPLACED" | "SAMPLE_RUN_REFUSED";

const START_REFUSAL_CODES = ["RUN_START_FAILED", "RUN_START_PLAN_EXPIRED", "RUN_START_ITEM_RAN_AGAIN", "RUN_START_READINESS_BLOCKED", "RUN_START_READINESS_UNAVAILABLE",
  "RUN_START_READINESS_CHANGED", "PREFLIGHT_EVIDENCE_EXPIRED", "PREFLIGHT_TIMEOUT"] as const;

export function commandFeedback(code: FeedbackCode): ErrorCatalogMessage {
  return formatErrorCatalogFailure(createErrorCatalogFailure(code, {}));
}

export function refusalFeedback(sampleRun: boolean): ErrorCatalogMessage {
  return commandFeedback(sampleRun ? "SAMPLE_RUN_REFUSED" : "COMMAND_REFUSED");
}

function servedRefusalCode(request: DashboardCommandRequest, reply: CommandResult): ErrorCatalogCode | undefined {
  if (reply.state === "rejected") {
    const { code } = reply;
    if (code === "SAMPLE_RUN_REFUSED") return code;
    const startCode = request.family === "start" ? START_REFUSAL_CODES.find(candidate => candidate === code) : undefined;
    if (startCode !== undefined) return startCode;
  }
  return request.family === "worker-browser" && (reply.state === "rejected" || reply.state === "conflict")
    ? ErrorCatalogCodeSchema.safeParse(reply.message).data : undefined;
}

function servedRefusal(request: DashboardCommandRequest, reply: CommandResult): ErrorCatalogMessage | undefined {
  const code = servedRefusalCode(request, reply);
  return code !== undefined && ERROR_CATALOG[code].parameters.safeParse({}).success
    ? formatErrorCatalogFailure(createErrorCatalogFailure(code, {})) : undefined;
}

function bulkChildOutcome(commandId: string, reply: BulkRunCommandOutcome): CommandOutcome | undefined {
  switch (bulkChildEffect(reply.outcome)) {
    case "unknown": return uncertainOutcome(commandId, reply, reply);
    case "none": return reply.outcome === "conflict" ? { kind: "conflict", commandId, reply, feedback: commandFeedback("COMMAND_CONFLICT") }
      : { kind: "refused", commandId, reply, feedback: refusalFeedback(reply.outcome === "refused" && reply.code === "SAMPLE_RUN_REFUSED") };
    case "landed": return undefined;
  }
}

function singleOutcome(request: DashboardCommandRequest, reply: CommandResult): CommandOutcome | undefined {
  const { commandId } = request;
  const effect = commandResultEffect(reply);
  if (effect === "unknown") return uncertainOutcome(commandId, reply, reply);
  if (effect === "landed") return undefined;
  const refusal = servedRefusal(request, reply);
  switch (reply.state) {
    case "conflict": return { kind: "conflict", commandId, reply, feedback: refusal ?? commandFeedback("COMMAND_CONFLICT") };
    case "confirmation-required": return { kind: "confirmation-required", commandId, reply, warningDigest: reply.warningDigest, feedback: commandFeedback("COMMAND_CONFIRMATION_REQUIRED") };
    case "rejected": return { kind: "refused", commandId, reply, feedback: refusal ?? commandFeedback("COMMAND_REFUSED") };
    case "applied": case "already-applied": case "pending": throw new CommandOutcomeInvalidError(commandId, "effect-contradicts-reply");
  }
}

export function unlandedOutcome(request: DashboardCommandRequest, reply: CommandResult | BulkRunCommandOutcome): CommandOutcome | undefined {
  return "outcome" in reply ? bulkChildOutcome(request.commandId, reply) : singleOutcome(request, reply);
}

export function staleWorkerRefusal(request: DashboardCommandRequest, outcome: CommandOutcome): CommandOutcome {
  return request.type === "remove-worker" && outcome.kind === "conflict" && outcome.feedback.code === "WORKER_TARGET_STALE"
    ? { ...outcome, kind: "refused" } : outcome;
}
