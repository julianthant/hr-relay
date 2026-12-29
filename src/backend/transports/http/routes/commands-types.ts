import type { DashboardCommandService } from "../../../runs/commands/command-service.js";
import type { BulkCommandAcceptanceAuthority, IdentityGateAnswerResolution } from "../../../runs/commands/operator-command-ingress.js";
import type { BulkRunCommandRequest, DashboardCommandRequest, CommandRequest, CommandResult, GateArmAnswerRequest, IdentityGateAnswerRequest, SavedWriteAnswerRequest } from "../../../../rules/commands/commands.js";
import type { createWorkerCommandResultQuery } from "../../../runs/queries/worker-command-result.js";
import type { createResumeCommandResultQuery } from "../../../runs/queries/resume-command-result.js";
import type { createStartCommandResultQuery } from "../../../runs/queries/start-command-result.js";

export interface CommandsRouteDeps {
  readonly clock: import("../../../../rules/time/clock.js").Clock;
  readonly commands: DashboardCommandService;
  readonly resolveWriteCommand: (request: CommandRequest) => CommandRequest;
  readonly commandJournal: { get(commandId: string): CommandRequest | undefined };
  readonly bulkCommandAcceptances: BulkCommandAcceptanceAuthority;
  readonly protectedCommandAcceptedAt: (commandId: string) => string | undefined;
  readonly resolveIdentityGateAnswer: (answer: IdentityGateAnswerRequest, journaled: CommandRequest | undefined) => IdentityGateAnswerResolution;
  readonly resolveSavedWriteAnswer?: (answer: SavedWriteAnswerRequest, journaled: CommandRequest | undefined) => IdentityGateAnswerResolution;
  readonly resolveGateArmAnswer: (answer: GateArmAnswerRequest, journaled: CommandRequest | undefined) => IdentityGateAnswerResolution;
  readonly workerCommandResult?: ReturnType<typeof createWorkerCommandResultQuery>;
  readonly resumeCommandResult?: ReturnType<typeof createResumeCommandResultQuery>;
  readonly startCommandResult?: ReturnType<typeof createStartCommandResultQuery>;
  readonly refuseSampleCommand?: (command: unknown) => CommandResult | undefined;
  readonly refuseInteractiveCommand?: (command: DashboardCommandRequest | BulkRunCommandRequest) => Response | undefined;
}
