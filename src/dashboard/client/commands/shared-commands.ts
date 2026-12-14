import { createErrorCatalogFailure,formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import { deriveBulkChildCommandId } from "../../../rules/commands/command-groups.js";
import {
BulkRunCommandRequestSchema,
BulkRunCommandResponseSchema,
DashboardCommandRequestSchema,
CommandResultSchema,
commandNoChangeResultMatches,
needsWorkerCapacity,
type BulkRunCommandRequest,
type BulkRunCommandResponse,
type DashboardCommandRequest,
type CommandResult
} from "../../../rules/commands/commands.js";
import { DashboardClientError } from "../errors.js";
import { parseOrThrow } from "../queries/query-parse.js";
import type { DashboardTransport } from "../transport.js";
import { affectedTargetsMatch } from "./command-targets.js";

function identityMismatch(response: unknown): never {
  throw new DashboardClientError({ kind: "protocol", code: "COMMAND_RESULT_IDENTITY_MISMATCH",
    message: formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_RESULT_IDENTITY_MISMATCH", {})).text,
    cause: response });
}

export function checkedCommandResult(command: DashboardCommandRequest, response: unknown): CommandResult {
  const result = parseOrThrow(CommandResultSchema, "POST /api/v1/commands", response);
  if (result.commandId !== command.commandId || result.state === "pending" && command.family !== "worker-browser") identityMismatch(response);
  if (result.state !== "applied" && result.state !== "already-applied") return result;
  if (result.workerStartup !== undefined && !needsWorkerCapacity(command)) identityMismatch(response);
  if (!commandNoChangeResultMatches(command, result) || !affectedTargetsMatch(command, result.affectedTargets)) identityMismatch(response);
  return result;
}

export function checkedBulkCommandResult(command: BulkRunCommandRequest, response: unknown): BulkRunCommandResponse {
  const result = parseOrThrow(BulkRunCommandResponseSchema, "POST /api/v1/commands/bulk", response);
  if (result.state === "refused") return result;
  if (result.bulkCommandId !== command.bulkCommandId || result.type !== command.type
    || result.requestedCount !== command.targets.length || result.results.length > command.targets.length
    || (result.results.length < command.targets.length && result.results.at(-1)?.outcome !== "errored")) identityMismatch(response);
  const ids = new Set<string>();
  for (const [index, child] of result.results.entries()) {
    if (child.runId !== command.targets[index].runId || child.commandId !== deriveBulkChildCommandId(command.bulkCommandId, child.runId)
      || ids.has(child.commandId) || (child.outcome === "errored" && index !== result.results.length - 1)) identityMismatch(response);
    ids.add(child.commandId);
  }
  return result;
}

export interface SharedCommands {
  executeCommand(request: unknown): Promise<CommandResult>;
  executeBulkCommand(request: unknown): Promise<BulkRunCommandResponse>;
}

export function createSharedCommands(transport: DashboardTransport): SharedCommands { return Object.freeze({

    async executeCommand(request: unknown): Promise<CommandResult> {
      const command = DashboardCommandRequestSchema.parse(request);
      const response = await transport.requestJson("/api/v1/commands", {
        method: "POST",
        body: JSON.stringify(command),
      });
      return checkedCommandResult(command, response);
    },

    async executeBulkCommand(request: unknown): Promise<BulkRunCommandResponse> {
      const bulk = BulkRunCommandRequestSchema.parse(request);
      const response = await transport.requestJson("/api/v1/commands/bulk", {
        method: "POST",
        body: JSON.stringify(bulk),
      });
      return checkedBulkCommandResult(bulk, response);
    }
}); }
