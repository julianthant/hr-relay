import { RunDisplayNameSchema } from "../../../models/run/display-name.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { runTarget } from "../lifecycle/run-fan-out.js";
import { lifecycleCommandId } from "../lifecycle/run-record-service.js";
import { applied, type CommandApplication } from "./command-application.js";
import type { CommandKernelDependencies } from "./command-kernel.js";
import { conflict, reject } from "./command-refusal.js";
import { lifecycleRun, requireRun, type RunCommand } from "./run-command-context.js";

type RunRenameCommand = Extract<RunCommand, { type: "rename" }>;

function trimmedDisplayName(request: RunRenameCommand) {
  const name = request.payload.displayName.trim();
  if (name.length === 0) return null;
  const parsed = RunDisplayNameSchema.safeParse(name);
  if (!parsed.success) reject(request, "invalid-value", parsed.error.issues.map(issue => issue.message).join("; "));
  return parsed.data;
}

export function executePresentation(
  dependencies: CommandKernelDependencies,
  repositories: AuthorityRepositories,
  request: RunRenameCommand,
  _now: string,
): CommandApplication {
  const current = requireRun(repositories, request, request.target.runId);
  if (current.version !== request.target.expectedVersion) {
    conflict(request, current.version, `run ${request.target.runId} is at version ${String(current.version)}, not `
      + `${String(request.target.expectedVersion)}; refresh before renaming it — the name you are holding may not be the name it has`);
  }
  const outcome = dependencies.lifecycle.transition({
    commandId: lifecycleCommandId("operator-rename", request.commandId),
    runId: request.target.runId,
    expectedVersion: request.target.expectedVersion,
    displayName: trimmedDisplayName(request),
  });
  lifecycleRun(request, outcome);
  return applied(request, [runTarget(request.target.runId)], [{
    target: runTarget(request.target.runId),
    before: current.version,
    after: current.version + 1,
  }]);
}
