import { publicWriteCommand } from "../commands/write-command-target.js";
import { WorkerBrowserCommandRequestSchema } from "../../../rules/commands/commands.js";
import { CommandIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { WorkerCommandResultWireSchema, type WorkerCommandResultWire } from "../../../models/dashboard/worker-command-result.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { isRetiredStoredCommand } from "./stored-run-read.js";

export function createWorkerCommandResultQuery(database: AuthorityDatabase, descriptors: { resolve(workflowId: string): unknown }) {
  return (commandId: string): WorkerCommandResultWire => {
    const id = CommandIdSchema.parse(commandId);
    return database.withAuthorityReadSnapshot(() => {
      const request = WorkerBrowserCommandRequestSchema.safeParse(database.authority.commands.get(id));
      if (!request.success || request.data.requestedBy !== LOCAL_OPERATOR_ACTOR_ID) return { state: "unavailable" };
      const audit = database.authority.commandAudits.findByCommand(id);
      if (audit === undefined) return { state: "unavailable" };
      if (canonicalJsonStringify(audit.request) !== canonicalJsonStringify(request.data)) throw new Error("worker-command-result-request-mismatch");
      // A retired workflow's worker command names that workflow in its request and result.
      if (isRetiredStoredCommand({ resolve: workflowId => descriptors.resolve(workflowId),
        runWorkflow: runId => database.authority.runs.get(runId)?.envelope.workflow,
        workerWorkflow: workerId => database.authority.workerSlots.get(workerId)?.workflow }, request.data, audit.result)) return { state: "unavailable" };
      return WorkerCommandResultWireSchema.parse({ state: "recorded", request: publicWriteCommand(request.data), result: audit.result });
    });
  };
}
