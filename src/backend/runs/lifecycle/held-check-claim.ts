import type { RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateDescendantHome } from "../../storage/sqlite/delegation-authority.js";
import { CanonicalClaimNextRequestSchema, CanonicalPauseRequestSchema, CanonicalWorkerTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";

export type ParkCommand = NonNullable<ReturnType<AuthorityRepositories["lifecycleJournal"]["findRunRevision"]>>;

export function appliedLifecycleCommand(repositories: AuthorityRepositories, commandId: string, owner?: ParkCommand) {
  const command = repositories.lifecycleJournal.getCommand(commandId);
  const audit = repositories.lifecycleJournal.findAuditByCommand(commandId);
  if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle" || command.commandId !== commandId
    || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.result.kind !== "run") return undefined;
  if (String(audit.auditId) !== commandId || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)) return undefined;
  const revision = owner ?? repositories.lifecycleJournal.findRunRevision(audit.result.runId, audit.result.appliedVersion);
  if (revision?.commandId !== commandId || canonicalJsonStringify(revision) !== canonicalJsonStringify(command)) return undefined;
  return { command, applied: audit.result, completedAt: audit.completedAt };
}

export type Applied = NonNullable<ReturnType<typeof appliedLifecycleCommand>>["applied"];

export function interruptEdit(repositories: AuthorityRepositories, runId: string, version: number, operation: "pause" | "resume") {
  const journal = repositories.lifecycleJournal;
  const audit = operation === "pause" ? journal.findRunPause(runId, version) : journal.findRunResume(runId, version);
  if (audit === undefined || audit.result.kind !== "run" || audit.result.appliedVersion !== version) return undefined;
  const entry = appliedLifecycleCommand(repositories, audit.request.commandId);
  if (entry === undefined || entry.command.operation !== operation || entry.command.fence.kind !== "version"
    || entry.command.fence.expectedVersion !== version - 1 || entry.applied.runId !== runId || entry.applied.terminal !== undefined
    || canonicalJsonStringify(entry.applied) !== canonicalJsonStringify(audit.result)) return undefined;
  return matchingInterruptRequest(entry, runId, version);
}

function matchingInterruptRequest(entry: NonNullable<ReturnType<typeof appliedLifecycleCommand>>, runId: string, version: number) {
  const parsed = CanonicalPauseRequestSchema.safeParse(entry.command.request);
  if (!parsed.success || parsed.data.commandId !== entry.command.commandId || parsed.data.runId !== runId || parsed.data.expectedVersion !== version - 1) return undefined;
  return { request: parsed.data, applied: entry.applied };
}

export function sameContinuation(left: Applied["continuation"], right: Applied["continuation"]) {
  return canonicalJsonStringify(left ?? null) === canonicalJsonStringify(right ?? null);
}

type Claim = { workerId: string; claimGeneration: number; claimedAt: string };
type Range = { version: number; through: number; continuation: Applied["continuation"] };

function claimFact(repositories: AuthorityRepositories, run: RunRecord, version: number, workerId: string): Claim | undefined {
  const { runId, attempt } = run.envelope;
  const journal = repositories.lifecycleJournal;
  const next = journal.findRunRevision(runId, version + 1);
  const worker = next?.operation === "pause" ? journal.findRunRevision(runId, version + 2) : next;
  if (worker?.fence.kind !== "claim" || worker.fence.workerId !== workerId) return undefined;
  const { claimGeneration } = worker.fence;
  const claims = repositories.runStateFacts.list(runId).filter(row => row.fact.kind === "claimed");
  const row = claims[claimGeneration - 1];
  if (claims.length !== run.claimGeneration || row?.runId !== runId || row.fact.kind !== "claimed"
    || row.fact.attempt !== attempt || row.fact.workerId !== workerId) return undefined;
  return { workerId, claimGeneration, claimedAt: row.fact.at };
}

function revision(repositories: AuthorityRepositories, runId: string, owner: ParkCommand, range: Range) {
  const entry = appliedLifecycleCommand(repositories, owner.commandId, owner);
  if (!entry || entry.applied.runId !== runId || entry.applied.appliedVersion !== range.version
    || entry.applied.terminal !== undefined || !sameContinuation(entry.applied.continuation, range.continuation)) return undefined;
  return entry;
}

function claimOwner(repositories: AuthorityRepositories, run: RunRecord, owner: ParkCommand, range: Range) {
  const entry = revision(repositories, run.envelope.runId, owner, range);
  const request = CanonicalClaimNextRequestSchema.safeParse(owner.request);
  if (!entry || owner.operation !== "claim-next" || owner.fence.kind !== "none" || !request.success
    || request.data.commandId !== owner.commandId
    || !authenticateDescendantHome(repositories, run, request.data.workflow)) return undefined;
  const claim = claimFact(repositories, run, range.version, request.data.workerId);
  if (!claim || Date.parse(claim.claimedAt) < Date.parse(owner.recordedAt) || Date.parse(claim.claimedAt) > Date.parse(entry.completedAt)) return undefined;
  return claim;
}

type Phase = "claimed" | "validating" | "running" | "node";

function workerPhase(run: RunRecord, owner: ParkCommand, claim: Claim, current: { version: number; phase: Phase }): Phase | undefined {
  const { commandId } = owner, { runId, startAt } = run.envelope;
  const parsed = CanonicalWorkerTransitionRequestSchema.safeParse(owner.request);
  if (!parsed.success || owner.operation !== "worker-transition"
    || commandId !== lifecycleCommandId("executor-transition", { runId, generation: claim.claimGeneration, version: current.version - 1 })) return undefined;
  const { lifecycle } = parsed.data;
  if (lifecycle.state !== "validating" && lifecycle.state !== "running" || lifecycle.workerId !== claim.workerId
    || lifecycle.claimedAt !== claim.claimedAt || Date.parse(lifecycle.heartbeatAt) < Date.parse(claim.claimedAt)) return undefined;
  if (lifecycle.state === "validating") return current.phase === "claimed" ? "validating" : undefined;
  if (lifecycle.currentNodeId === undefined) return current.phase === "validating" ? "running" : undefined;
  return current.phase === "running" && lifecycle.currentNodeId === startAt ? "node" : undefined;
}

function ownsClaim(command: ParkCommand, runId: string, owner: Claim) {
  const { workerId, claimGeneration } = owner, { fence, commandId } = command;
  if (fence.kind !== "claim" || fence.workerId !== workerId || fence.claimGeneration !== claimGeneration) return false;
  const claim = { workerId, claimGeneration };
  if (command.operation === "worker-transition") {
    const parsed = CanonicalWorkerTransitionRequestSchema.safeParse(command.request);
    return parsed.success && canonicalJsonStringify(command.request) === canonicalJsonStringify({ commandId, runId, claim, lifecycle: parsed.data.lifecycle });
  }
  return canonicalJsonStringify(command.request) === canonicalJsonStringify({ commandId, runId, claim });
}

export function claimedPause(repositories: AuthorityRepositories, run: RunRecord, owner: ParkCommand, range: Range) {
  const claim = claimOwner(repositories, run, owner, range);
  if (!claim) return undefined;
  const { runId } = run.envelope, generation = claim.claimGeneration;
  let phase: Phase = "claimed", pause: ReturnType<typeof interruptEdit>;
  for (let version = range.version + 1; version <= range.through; version++) {
    const command = repositories.lifecycleJournal.findRunRevision(runId, version);
    if (!command || !revision(repositories, runId, command, { ...range, version })) return undefined;
    if (command.operation === "pause") {
      if (pause) return undefined;
      pause = interruptEdit(repositories, runId, version, "pause");
      if (pause?.request.origin !== "shutdown") return undefined;
      continue;
    }
    if (!ownsClaim(command, runId, claim)) return undefined;
    if (command.operation === "renew-claim") continue;
    if (command.operation === "acknowledge-pause") {
      if (!pause || command.commandId !== lifecycleCommandId("executor-pause", { runId, generation, commandId: pause.request.commandId })) return undefined;
      return { version, generation, pause };
    }
    const next: Phase | undefined = workerPhase(run, command, claim, { version, phase });
    if (!next) return undefined;
    phase = next;
  }
  return undefined;
}
