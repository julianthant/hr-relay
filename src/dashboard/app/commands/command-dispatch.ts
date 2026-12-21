import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import type { QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import type { ParkedWriteDetailWire, RunDetailWire, RunWorkbookWritesWire } from "../../../models/dashboard/run-detail.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import { systemClock } from "../../../rules/time/clock.js";
import type { IdentityGateAnswer, IdentityGatePayload } from "../../surfaces/run-detail/identity/identity-ceremony.js";
import type { ActionTarget } from "../../surfaces/shared/actions/actions.js";
import { refused, type ComposeInput } from "./command-compose.js";
import { composeGateAnswer } from "./command-compose-gate.js";
import { composeRename, composeRetry, composeRunLifecycle } from "./command-compose-run.js";
import { composeParkedCheck, composeReferenceRowChoice, composeWorkbookRowChoice, composeWriteDecision } from "./command-compose-writes.js";
import type { StandaloneRetryFacts } from "./retry-source.js";

export { verifyShellCommandEffect } from "./command-effect.js";
export { batchMemberRetryAction, batchMemberRetrySourceMatches, childRetrySourceMatches, isStandaloneOcrRoot, standaloneRetryAction } from "./retry-source.js";
export { composeStopWorkerCommand, composePlanWorkerCountCommand, composeSpawnWorkerCommand } from "./worker-command-dispatch.js";

export type CommandAction = Extract<ActionDescriptorWire, { kind: "command" }>;

export type ComposedCommand =
  | { readonly state: "ready"; readonly request: unknown }
  | { readonly state: "refused"; readonly reason: string };

export interface CommandContext {
  readonly actorId: string;
  readonly source: "queue" | "run-detail";
  readonly gate?: IdentityGatePayload | undefined;
  readonly gateId?: string | undefined;
  readonly parkedWrite?: ParkedWriteDetailWire | undefined;
  readonly childRetry?: RunDetailWire["childRetry"];
  readonly batchMemberRetry?: QueueSurfaceWire;
  readonly standaloneRetry?: StandaloneRetryFacts;
  readonly cancelledStandaloneRetry?: QueueSurfaceWire | undefined;
  readonly queueMemberRetry?: QueueSurfaceWire | undefined;
  readonly transactionId?: string | undefined;
  readonly workbookWrite?: RunWorkbookWritesWire["operations"][number];
  readonly workbookAnswer?: Extract<CommandRequest, { type: "resolve-workbook-row" }>["payload"];
  readonly workbookReferenceChoice?: NonNullable<RunWorkbookWritesWire["referenceChoices"]>[number];
  readonly workbookReferenceAnswer?: Extract<CommandRequest, { type: "resolve-workbook-reference-row" }>["payload"];
  readonly gateAnswer?: IdentityGateAnswer | undefined;
  readonly renameAnswer?: string | undefined;
  readonly commandId?: string | undefined;
  readonly requestedAt?: string | undefined;
}

const COMPOSERS: Readonly<Record<CommandAction["command"], (input: ComposeInput) => ComposedCommand>> = Object.freeze({
  "resolve-workbook-reference-row": composeReferenceRowChoice,
  "resolve-workbook-row": composeWorkbookRowChoice,
  retry: composeRetry,
  archive: () => refused("Archive page removed"),
  pause: composeRunLifecycle,
  resume: composeRunLifecycle,
  cancel: composeRunLifecycle,
  bump: composeRunLifecycle,
  delete: composeRunLifecycle,
  rename: composeRename,
  "resolve-gate": composeGateAnswer,
  "check-parked-write": composeParkedCheck,
  "recheck-write": composeWriteDecision,
  "resolve-write-absent": composeWriteDecision,
  "fail-read-back": composeWriteDecision,
});

export function composeCommandRequest(action: CommandAction, target: ActionTarget, context: CommandContext): ComposedCommand {
  return COMPOSERS[action.command]({ action, target, context, envelope: {
    commandId: context.commandId ?? crypto.randomUUID(),
    requestedAt: context.requestedAt ?? systemClock.now().toISOString(),
    requestedBy: context.actorId,
    source: context.source,
  } });
}
