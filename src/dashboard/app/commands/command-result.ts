import type { WorkflowBootstrapPrimitive } from "../../../models/dashboard/bootstrap.js";
import type { CommandExecutionReply } from "./command-executor.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { commandResultEffect } from "../../../rules/commands/command-lifecycle.js";
import type { CommandResult } from "../../../rules/commands/commands.js";
import { toastSentence } from "../../ds/primitives/toast-model.js";
import { DashboardClientError } from "../../client/errors.js";

export function beforeEffectRefusal(error: unknown): boolean {
  return error instanceof DashboardClientError && error.kind === "http"
    && (error.code === "OPERATOR_MUTATION_ORIGIN_REFUSED" || error.code === "OPERATOR_MUTATION_MEDIA_TYPE_REFUSED");
}

type CommandRejectionCode = Extract<CommandResult, { state: "rejected" }>["code"];

export type CommandSettlement =
  | { readonly kind: "applied"; readonly replayed: boolean }
  | { readonly kind: "refused"; readonly reason: "confirmation-required"; readonly problem: string; readonly message: string; readonly warningDigest: string }
  | {
    readonly kind: "refused";
    readonly reason: "conflict";
    readonly problem: string;
    readonly message: string;
    readonly currentVersion: number;
  }
  | {
    readonly kind: "refused";
    readonly reason: "rejected";
    readonly problem: string;
    readonly message: string;
    readonly code: CommandRejectionCode;
  };

export class CommandResultUnknownEffectError extends Error {
  constructor(readonly result: CommandResult) {
    super(`command-result-unknown-effect: ${result.state === "rejected" ? `rejected ${result.code}` : result.state}; retain the original attempt until served readback`);
    this.name = "CommandResultUnknownEffectError";
  }
}

export function settleCommandResult(result: CommandResult): CommandSettlement {
  if (result.state === "pending" || commandResultEffect(result) === "unknown") throw new CommandResultUnknownEffectError(result);
  switch (result.state) {
    case "applied":
      return { kind: "applied", replayed: false };
    case "already-applied":
      return { kind: "applied", replayed: true };
    case "confirmation-required":
      return { kind: "refused", reason: "confirmation-required", problem: result.message, message: result.message, warningDigest: result.warningDigest };
    case "conflict":
      return {
        kind: "refused",
        reason: "conflict",
        problem: `${result.message} The server is now at version ${String(result.currentVersion)} — `
          + "reopen the run to see what changed before re-applying.",
        message: result.message,
        currentVersion: result.currentVersion,
      };
    case "rejected":
      return {
        kind: "refused",
        reason: "rejected",
        problem: result.message,
        message: result.message,
        code: result.code,
      };
  }
}

export function sampleRunRefusalToast() {
  return { tone: "danger" as const, title: toastSentence(ERROR_CATALOG.SAMPLE_RUN_REFUSED.text, "Sample runs cannot start") };
}

export function retryLaunchReason(reply: CommandExecutionReply | undefined, workflows: readonly WorkflowBootstrapPrimitive[]): string | undefined {
  if (reply === undefined || !("state" in reply) || reply.state !== "rejected" || reply.code !== "policy-refused") return undefined;
  for (const { start: { launchModes } } of workflows) {
    if (launchModes.state !== "live" && launchModes.reason === reply.message) return launchModes.reason;
  }
  return undefined;
}
