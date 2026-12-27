import type { z } from "zod";
import type { RunRecord } from "../../../../models/run/record.js";
import { CanonicalCrashRecoveryRequestSchema } from "../../../../models/run/worker.js";
import type { RunLifecycleCommandRecordSchema } from "../../../../rules/commands/commands.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { authenticateDescendantHome } from "../delegation-authority.js";
import { CanonicalClaimNextRequestSchema, CanonicalPauseRequestSchema,
  CanonicalRenewClaimRequestSchema, CanonicalTransitionRequestSchema, CanonicalWorkerTransitionRequestSchema } from "../run-store-contracts.js";

type Command = z.infer<typeof RunLifecycleCommandRecordSchema>;
type RecoveryRequest = z.infer<typeof CanonicalCrashRecoveryRequestSchema>;

function sameClaim(request: Pick<RecoveryRequest, "runId" | "claim">, crash: RecoveryRequest) {
  return request.runId === crash.runId && request.claim.workerId === crash.claim.workerId
    && request.claim.claimGeneration === crash.claim.claimGeneration;
}

type Entry = Readonly<{ command: Command; version: number }>;
type Execution = {
  state: "claimed" | "validating" | "running";
  node: string | undefined;
  eligibleNode: string | undefined;
  pauseId: string | undefined;
  stopped: boolean;
};

function workerStep(entry: Entry, crash: RecoveryRequest, execution: Execution) {
  const request = CanonicalWorkerTransitionRequestSchema.parse(entry.command.request);
  const { lifecycle, expectedVersion } = request;
  if (!sameClaim(request, crash) || (expectedVersion !== undefined && expectedVersion !== entry.version - 1)) return false;
  if (lifecycle.state === "claimed") return execution.state === "claimed" && lifecycle.workerId === crash.claim.workerId;
  if (lifecycle.state !== "validating" && lifecycle.state !== "running") return false;
  if (lifecycle.workerId !== crash.claim.workerId) return false;
  if (lifecycle.state === "validating" ? execution.state === "running" : execution.state === "claimed") return false;
  execution.state = lifecycle.state;
  execution.node = lifecycle.state === "running" ? lifecycle.currentNodeId : undefined;
  return true;
}

function mutate(entry: Entry, crash: RecoveryRequest, execution: Execution) {
  const { command, version } = entry;
  if (command.operation === "worker-transition") return workerStep(entry, crash, execution);
  if (command.operation === "renew-claim") return sameClaim(CanonicalRenewClaimRequestSchema.parse(command.request), crash);
  if (execution.stopped) return false;
  if (command.operation === "pause") {
    const pause = CanonicalPauseRequestSchema.parse(command.request);
    if (pause.runId !== crash.runId || pause.expectedVersion !== version - 1) return false;
    execution.pauseId = execution.pauseId === undefined ? pause.commandId : undefined;
    return true;
  }
  if (command.operation !== "transition" || !requestsStop(command, crash.runId, version - 1)) return false;
  execution.stopped = true;
  return true;
}

function repeatPause(entry: Entry, crash: RecoveryRequest, execution: Execution) {
  if (entry.command.operation !== "pause" || execution.pauseId === undefined || execution.stopped) return false;
  const pause = CanonicalPauseRequestSchema.parse(entry.command.request);
  return pause.runId === crash.runId && pause.expectedVersion === entry.version && pause.commandId !== execution.pauseId;
}

function ownsClaim(repositories: AuthorityRepositories, first: Entry, crash: RecoveryRequest, run: RunRecord) {
  if (first.command.operation !== "claim-next" || first.version < 2) return false;
  const claim = CanonicalClaimNextRequestSchema.parse(first.command.request);
  if (claim.workerId !== crash.claim.workerId) return false;
  return run.envelope.parent === undefined ? claim.workflow === run.envelope.workflow
    : authenticateDescendantHome(repositories, run, claim.workflow);
}

function preservesClaim(entries: readonly Entry[], crash: RecoveryRequest, run: RunRecord, preparePath: string) {
  const execution: Execution = { state: "claimed", node: undefined, eligibleNode: undefined, pauseId: undefined, stopped: false };
  let version = entries[0].version;
  for (const entry of entries.slice(1)) {
    if (entry.version === version && repeatPause(entry, crash, execution)) continue;
    if (entry.version !== version + 1 || !mutate(entry, crash, execution)) return false;
    if (execution.pauseId === undefined && !execution.stopped) execution.eligibleNode = execution.node;
    else if (execution.node !== execution.eligibleNode) execution.eligibleNode = undefined;
    version = entry.version;
  }
  return version === crash.expectedVersion && matchesPark(execution, run, preparePath);
}

function matchesPark(execution: Execution, run: RunRecord, preparePath: string) {
  if (execution.stopped !== (run.cancelRequested === true)) return false;
  if (execution.node === undefined || execution.eligibleNode !== execution.node || preparePath !== `${run.envelope.traceId}/${execution.node}/prepare`) return false;
  return run.pause === undefined ? execution.pauseId === undefined : run.pause.state === "requested" && run.pause.commandId === execution.pauseId;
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

export function provedCrashHistory(repositories: AuthorityRepositories, entries: readonly Entry[], run: RunRecord, preparePath: string) {
  const index = entries.findIndex(({ command }) => command.operation === "recover-crash");
  if (index < 1 || run.lifecycle.state !== "parked-write" || entries.at(-1)?.version !== run.version) return false;
  const park = entries[index];
  const crash = CanonicalCrashRecoveryRequestSchema.parse(park.command.request);
  if (crash.runId !== run.envelope.runId || crash.expectedVersion !== park.version - 1
    || Number(crash.claim.claimGeneration) !== Number(run.claimGeneration) || crash.now !== run.lifecycle.parkedAt) return false;
  return ownsClaim(repositories, entries[0], crash, run)
    && preservesClaim(entries.slice(0, index), crash, run, preparePath)
    && entries.slice(index + 1).every(({ command, version }, offset) =>
      version === park.version + 1 + offset && renamed(command, crash.runId, version - 1));
}
