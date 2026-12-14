import type { BulkRunCommandOutcome, CommandResult, DashboardCommandRequest } from "../../../rules/commands/commands.js";
import type { CommandReadbackVerification } from "./command-executor.js";

export type CommandReply = CommandResult | BulkRunCommandOutcome;
export type AffectedTarget = Extract<CommandResult, { affectedTargets: unknown }>["affectedTargets"][number];
export type RunRequest = Extract<DashboardCommandRequest, { family: "run" }>;

export const mismatch = (evidence: unknown): CommandReadbackVerification => ({ state: "mismatch", evidence });

export function matchedWhen(matches: boolean, evidence: unknown): CommandReadbackVerification {
  return { state: matches ? "matched" : "mismatch", evidence };
}

export function affectedTargets(reply: CommandReply): readonly AffectedTarget[] | undefined {
  return "affectedTargets" in reply ? reply.affectedTargets : undefined;
}

export function onlyRunAffected(reply: CommandReply, runId: string): boolean {
  const targets = affectedTargets(reply);
  return targets?.length === 1 && targets[0]?.family === "run" && targets[0].runId === runId;
}
