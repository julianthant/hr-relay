import { StartCommandRequestSchema, type CommandRequest } from "../../../rules/commands/commands.js";
import { CommandIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { StartCommandResultWireSchema, type StartCommandResultWire } from "../../../models/dashboard/start-command-result.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";

export function createStartCommandResultQuery(database: Pick<AuthorityDatabase, "authority" | "withAuthorityReadSnapshot">, descriptors: { resolve(workflowId: string): unknown },
  heldStart: (commandId: string) => CommandRequest | undefined) {
  return (commandId: string): StartCommandResultWire => {
    const id = CommandIdSchema.parse(commandId);
    return database.withAuthorityReadSnapshot(() => {
      const request = StartCommandRequestSchema.safeParse(database.authority.commands.get(id) ?? heldStart(id));
      if (!request.success || request.data.requestedBy !== LOCAL_OPERATOR_ACTOR_ID) return { state: "unavailable" };
      if (descriptors.resolve(request.data.target.workflowId) === undefined) return { state: "unavailable" };
      const audit = database.authority.commandAudits.findByCommand(id);
      if (audit === undefined) return { state: "pending" };
      if (canonicalJsonStringify(audit.request) !== canonicalJsonStringify(request.data)) throw new Error("start-command-result-request-mismatch");
      return StartCommandResultWireSchema.parse({ state: "recorded", request: request.data, result: audit.result });
    });
  };
}
