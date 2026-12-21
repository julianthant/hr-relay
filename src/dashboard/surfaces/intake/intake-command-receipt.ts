import { IntakeCommandResultWireSchema, type IntakeCommandResultWire } from "../../../models/dashboard/workbooks.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { CommandRequest, CommandResult, DashboardCommandRequest } from "../../../rules/commands/commands.js";
import type { CommandExecutor, RetainedCommandAttempt } from "../../app/commands/command-executor.js";
import type { DashboardClient } from "../../client/index.js";

type IntakeRequest = Extract<CommandRequest, { family: "intake" }>;
export type IntakeReceipt = Extract<IntakeCommandResultWire, { state: "recorded" }>;
export type IntakeConfirmation = "applied" | "accepted";

export function earlierIntakeConfirmation(readback: object): IntakeConfirmation | null {
  if (!("earlierReceipt" in readback)) return null;
  const receipt = IntakeCommandResultWireSchema.parse(readback.earlierReceipt);
  if (receipt.state !== "recorded") throw new Error("Earlier Intake confirmation lacks a recorded receipt");
  return receipt.appliedVersion === null ? "accepted" : "applied";
}

async function matchingIntakeReceipt(client: DashboardClient, request: IntakeRequest, sent: DashboardCommandRequest = request): Promise<IntakeReceipt | undefined> {
  const record = await client.intakeCommandResult(request.target.intakeSessionId, sent.commandId);
  return record.state === "recorded"
    && canonicalJsonStringify(record.request) === canonicalJsonStringify({ ...sent, requestedAt: record.request.requestedAt }) ? record : undefined;
}

export function observeIntakeReceipt(client: DashboardClient, request: IntakeRequest, keep: (receipt: IntakeReceipt | undefined) => void) {
  return async (sent: DashboardCommandRequest): Promise<CommandResult | undefined> => {
    const receipt = await matchingIntakeReceipt(client, request, sent);
    keep(receipt);
    return receipt?.result;
  };
}

export function observeIntakeSettlement(executor: CommandExecutor | undefined, commandId: string | undefined, accept: (attempt: RetainedCommandAttempt | undefined) => void) {
  if (executor === undefined || commandId === undefined) return;
  let live = true;
  void executor.whenSettled(commandId).then(() => {
    if (live) accept(executor.retainedAttempts().find(entry => entry.request.commandId === commandId));
  });
  return () => { live = false; };
}
