import type { z } from "zod";
import type { RunRecord } from "../../../../models/run/record.js";
import { CanonicalCrashRecoveryRequestSchema } from "../../../../models/run/worker.js";
import type { RunLifecycleCommandRecordSchema } from "../../../../rules/commands/commands.js";
import { CanonicalPauseRequestSchema, CanonicalRenewClaimRequestSchema, CanonicalTransitionRequestSchema, CanonicalWorkerTransitionRequestSchema } from "../run-store-contracts.js";

type Command = z.infer<typeof RunLifecycleCommandRecordSchema>;
type RecoveryRequest = z.infer<typeof CanonicalCrashRecoveryRequestSchema>;

function sameClaim(request: Pick<RecoveryRequest, "runId" | "claim">, crash: RecoveryRequest) {
  return request.runId === crash.runId && request.claim.workerId === crash.claim.workerId
    && request.claim.claimGeneration === crash.claim.claimGeneration;
}

function runningStep(command: Command, crash: RecoveryRequest, version: number) {
  if (command.operation === "renew-claim") return sameClaim(CanonicalRenewClaimRequestSchema.parse(command.request), crash);
  const request = CanonicalWorkerTransitionRequestSchema.parse(command.request);
  return sameClaim(request, crash) && request.lifecycle.state === "running" && request.lifecycle.workerId === crash.claim.workerId
    && (request.expectedVersion === undefined || request.expectedVersion === version);
}

function preservesClaim(commands: readonly Command[], crash: RecoveryRequest, run: RunRecord) {
  if (commands[0]?.operation !== "worker-transition") return false;
  let stopped = false;
  let pauseId: string | undefined;
  let version = crash.expectedVersion - commands.length;
  for (const command of commands) {
    if (command.operation === "worker-transition" || command.operation === "renew-claim") {
      if (!runningStep(command, crash, version)) return false;
    } else if (command.operation === "pause" && !stopped) {
      const pause = CanonicalPauseRequestSchema.parse(command.request);
      if (pause.runId !== crash.runId || pause.expectedVersion !== version) return false;
      pauseId = pauseId === undefined ? pause.commandId : undefined;
    } else if (command.operation === "transition" && !stopped && run.cancelRequested === true) {
      if (!requestsStop(command, crash.runId, version)) return false;
      stopped = true;
    } else return false;
    version += 1;
  }
  return run.pause === undefined ? pauseId === undefined : run.pause.state === "requested" && run.pause.commandId === pauseId;
}

function requestsStop(command: Command, runId: string, version: number) {
  const request = CanonicalTransitionRequestSchema.parse(command.request);
  return request.runId === runId && request.expectedVersion === version && "lifecycle" in request
    && request.lifecycle.state === "terminal" && request.lifecycle.outcome === "cancelled";
}

function renamed(command: Command, runId: string, version: number) {
  if (command.operation !== "transition") return false;
  const request = CanonicalTransitionRequestSchema.parse(command.request);
  return "displayName" in request && request.runId === runId && request.expectedVersion === version;
}

export function provedCrashHistory(commands: readonly Command[], run: RunRecord) {
  const index = commands.findIndex(command => command.operation === "recover-crash");
  if (index < 1 || run.lifecycle.state !== "parked-write") return false;
  const crash = CanonicalCrashRecoveryRequestSchema.parse(commands[index].request);
  if (crash.runId !== run.envelope.runId || crash.expectedVersion !== run.version - commands.length + index
    || Number(crash.claim.claimGeneration) !== Number(run.claimGeneration) || crash.now !== run.lifecycle.parkedAt) return false;
  return preservesClaim(commands.slice(0, index), crash, run)
    && commands.slice(index + 1).every((command, offset) => renamed(command, crash.runId, crash.expectedVersion + 1 + offset));
}
