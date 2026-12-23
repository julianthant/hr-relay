import type { StartCommandResultWire } from "../../../models/dashboard/start-command-result.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { CommandOutcome } from "../../app/commands/command-executor.js";
import { readBack } from "../../app/commands/command-readback.js";
import { unlandedOutcome } from "../../app/commands/command-reply.js";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import { checkedCommandResult } from "../../client/commands/shared-commands.js";
import type { LaunchFinalCommand } from "./run-launch-readback.js";

type RecordedStart = Extract<StartCommandResultWire, { state: "recorded" }>;
type LostStart = Readonly<{ command: LaunchFinalCommand; sent: CommandOutcome; binding: () => DashboardCommandBinding | undefined }>;

function recordedOutcome({ request, result }: RecordedStart, command: LaunchFinalCommand): CommandOutcome {
  if (canonicalJsonStringify([request.target, request.payload]) !== canonicalJsonStringify([command.target, command.payload])) throw new Error("RUN_LAUNCH_RECORD_MISMATCH");
  const reply = checkedCommandResult(command, result);
  return unlandedOutcome(command, reply) ?? { kind: "confirmed", commandId: command.commandId, reply, readback: request };
}

export async function lookUpStart({ command, sent, binding }: LostStart): Promise<CommandOutcome> {
  const record = await readBack(async signal => {
    const current = binding();
    if (current === undefined || current.scope.actorId !== command.requestedBy) throw new Error("RUN_LAUNCH_AUTHORITY_UNAVAILABLE");
    return current.authority.epoch.client.startCommandResult(command.commandId, signal);
  }, ({ state }) => state === "recorded");
  return record?.state === "recorded" ? recordedOutcome(record, command) : sent;
}
