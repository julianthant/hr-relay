import { notSavedHoldMessage } from "../decisions/decision-catalog.js";
import type { RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deriveWriteAuthorityReason, interruptedWriteReason } from "../../../rules/write-safety/write-authority-reason.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { CanonicalRequeueRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { parkClaimWorker } from "./held-check-claim.js";
import { appliedLifecycleCommand, sameContinuation, type Applied, type ParkCommand } from "./held-check-journal.js";

type ParkedIntent = Extract<WriteIntentRecord, { status: "parked" }>;
type RequestedIntent = ParkedIntent & Readonly<{ recheck: NonNullable<ParkedIntent["recheck"]> }>;
type ParkedLifecycle = Extract<RunRecord["lifecycle"], { state: "parked-write" }>;
type TimelineEvent = ReturnType<AuthorityRepositories["timelineEvents"]["page"]>[number];

type ParkOwner = { workerId: string; envelope: RunRecord["envelope"]; claimGeneration: number };

function workerPark(command: ParkCommand, run: ParkOwner, lifecycle: ParkedLifecycle, expectedVersion: number): boolean {
  const { commandId, fence } = command;
  if (fence.kind !== "claim" || fence.workerId !== run.workerId || fence.claimGeneration !== Number(run.claimGeneration)) return false;
  const runId = run.envelope.runId, identity = { runId, generation: run.claimGeneration, version: expectedVersion };
  const sequencer = commandId === lifecycleCommandId("sequencer-transition", identity);
  if (!sequencer && commandId !== lifecycleCommandId("executor-transition", identity)) return false;
  const claim = { workerId: fence.workerId, claimGeneration: fence.claimGeneration };
  const request = { commandId, runId, claim, lifecycle, ...(sequencer ? { expectedVersion } : {}) };
  return canonicalJsonStringify(command.request) === canonicalJsonStringify(request);
}

function recoveryReason(intent: RequestedIntent, detail: string): boolean {
  const reason = deriveWriteAuthorityReason("recovery-probe-unknown", "authority-row", detail);
  return intent.parkedCode === "unknown" && canonicalJsonStringify(intent.authorityReason) === canonicalJsonStringify(reason);
}

function recoveryPark(command: ParkCommand, run: ParkOwner, intent: RequestedIntent, lifecycle: ParkedLifecycle): boolean {
  const { commandId, fence, operation } = command;
  const { runId } = run.envelope;
  if (operation === "transition" && fence.kind === "version") {
    const { expectedVersion } = fence;
    return commandId === lifecycleCommandId("recover-stopped-write", { runId, version: expectedVersion })
      && recoveryReason(intent, "recheck-blocked-by-earlier-stop")
      && canonicalJsonStringify(command.request) === canonicalJsonStringify({ commandId, runId, expectedVersion, lifecycle });
  }
  if (operation === "recover-crash") return crashPark(command, run, intent, lifecycle);
  if (operation !== "requeue" || fence.kind !== "version") return false;
  return lostClaimPark(command, run, fence.expectedVersion) && recoveryReason(intent, "recheck-claim-lost");
}

function crashPark(command: ParkCommand, run: ParkOwner, intent: RequestedIntent, lifecycle: ParkedLifecycle): boolean {
  const { commandId, fence } = command;
  if (fence.kind !== "terminal") return false;
  const { runId } = run.envelope;
  const claim = { workerId: fence.workerId, claimGeneration: fence.claimGeneration };
  const request = { commandId, runId, expectedVersion: fence.expectedVersion, claim, now: lifecycle.parkedAt };
  const interrupted = intent.parkedCode === "unknown" && canonicalJsonStringify(intent.authorityReason) === canonicalJsonStringify(interruptedWriteReason());
  return fence.workerId === run.workerId && fence.claimGeneration === Number(run.claimGeneration) && canonicalJsonStringify(command.request) === canonicalJsonStringify(request)
    && (interrupted || recoveryReason(intent, "recheck-worker-crashed") || recoveryReason(intent, "absence-unused-before-crash"));
}

function lostClaimPark(command: ParkCommand, run: ParkOwner, version: number): boolean {
  const request = CanonicalRequeueRequestSchema.safeParse(command.request);
  return request.success && request.data.commandId === command.commandId && request.data.runId === run.envelope.runId
    && request.data.expectedVersion === version
    && request.data.claim?.workerId === run.workerId && request.data.claim.claimGeneration === Number(run.claimGeneration);
}

function workerRelease(command: ParkCommand, owner: ParkOwner, expectedVersion: number, intent: RequestedIntent) {
  if (!recoveryReason(intent, "recheck-prerequisite-unproved")) return "claimed";
  const identity = { runId: owner.envelope.runId, generation: owner.claimGeneration, version: expectedVersion };
  if (command.commandId !== lifecycleCommandId("executor-transition", identity)) return false;
  if (intent.message === notSavedHoldMessage(intent.taskId, "earlier-read")) return "failed-read";
  if (intent.message === notSavedHoldMessage(intent.taskId, "new-save")) return "not-started";
  if (intent.message === "The run stopped before saving again. Answer again to check it.") return "stopped";
  return "claimed";
}

function parkKind(command: ParkCommand, owner: ParkOwner, expectedVersion: number, { intent, lifecycle }: { intent: RequestedIntent; lifecycle: ParkedLifecycle }) {
  if (intent.authorityReason.code === "interrupted-write" && command.operation !== "recover-crash") return false;
  if (command.operation === "worker-transition") return workerPark(command, owner, lifecycle, expectedVersion)
    && workerRelease(command, owner, expectedVersion, intent);
  if (!("expectedVersion" in command.fence) || command.fence.expectedVersion !== expectedVersion || !recoveryPark(command, owner, intent, lifecycle)) return false;
  if (command.operation === "transition") return "queued";
  return recoveryReason(intent, "absence-unused-before-crash") ? "claimed" : "interrupted";
}

export function authenticatedPark(repositories: AuthorityRepositories, run: RunRecord,
  { event, lifecycle, check }: { event: TimelineEvent; lifecycle: ParkedLifecycle; check: { intent: RequestedIntent; queued: Applied & { generation: number } } }, version: number) {
  const command = repositories.lifecycleJournal.findRunRevision(run.envelope.runId, version);
  if (command === undefined || event.eventId !== lifecycleCommandId("timeline-lifecycle", command.commandId)) return false;
  const entry = appliedLifecycleCommand(repositories, command.commandId, command);
  if (entry === undefined || entry.applied.runId !== run.envelope.runId || entry.applied.appliedVersion !== version || entry.applied.terminal !== undefined
    || Date.parse(event.recordedAt) > Date.parse(entry.completedAt) || !sameContinuation(entry.applied.continuation, check.queued.continuation)) return false;
  const workerId = parkClaimWorker(repositories, run, check.queued.generation, version);
  if (workerId === undefined) return false;
  const owner = { workerId, envelope: run.envelope, claimGeneration: check.queued.generation };
  return parkKind(command, owner, version - 1, { intent: check.intent, lifecycle });
}
