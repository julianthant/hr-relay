import type { StartCommandResultWire } from "../../../models/dashboard/start-command-result.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { CommandOutcome } from "../../app/commands/command-executor.js";
import { commandAttemptView } from "../../app/commands/command-outcome.js";
import { READBACK_WAITS_MS, readBack } from "../../app/commands/command-readback.js";
import { unlandedOutcome } from "../../app/commands/command-reply.js";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import { checkedCommandResult } from "../../client/commands/shared-commands.js";
import type { LaunchFinalCommand } from "./run-launch-readback.js";

type RecordedStart = Extract<StartCommandResultWire, { state: "recorded" }>;
export type StartLookup = Readonly<{ binding: () => DashboardCommandBinding | undefined; wanted: () => boolean }>;

function recordedOutcome({ request, result }: RecordedStart, command: LaunchFinalCommand): CommandOutcome {
  if (canonicalJsonStringify([request.target, request.payload]) !== canonicalJsonStringify([command.target, command.payload])) throw new Error("RUN_LAUNCH_RECORD_MISMATCH");
  const reply = checkedCommandResult(command, result);
  return unlandedOutcome(command, reply) ?? { kind: "confirmed", commandId: command.commandId, reply, readback: request };
}

async function lookUp(command: LaunchFinalCommand, { binding, wanted }: StartLookup, waits: readonly number[]): Promise<CommandOutcome | undefined> {
  const read = async (signal: AbortSignal) => {
    const current = binding();
    if (current === undefined || current.scope.actorId !== command.requestedBy) throw new Error("RUN_LAUNCH_AUTHORITY_UNAVAILABLE");
    return current.authority.epoch.client.startCommandResult(command.commandId, signal);
  };
  for (let look = 0; wanted(); look += 1) {
    const record = await readBack(read, undefined, [waits[look] ?? Math.max(...READBACK_WAITS_MS)]);
    if (record?.state === "recorded") return recordedOutcome(record, command);
    if (record?.state === "unavailable" && look >= waits.length - 1) return undefined;
  }
  return undefined;
}

export function lookUpStart(command: LaunchFinalCommand, lookup: StartLookup): Promise<CommandOutcome | undefined> {
  return lookUp(command, lookup, READBACK_WAITS_MS);
}

export async function startedEarlier(commands: readonly LaunchFinalCommand[], lookup: StartLookup): Promise<CommandOutcome | undefined> {
  for (const command of commands) {
    const found = await lookUp(command, lookup, [0]);
    if (found !== undefined && commandAttemptView(found).view === "landed") return found;
  }
  return undefined;
}
