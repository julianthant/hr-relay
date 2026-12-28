import type { CommandRequest } from "../../../rules/commands/commands.js";
import type { RunRecord } from "../../../models/run/record.js";
import { stopPauseCommandId } from "../../../rules/commands/lifecycle-command-id.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateDescendantHome } from "../../storage/sqlite/delegation-authority.js";
import { CanonicalClaimNextRequestSchema, CanonicalPauseRequestSchema, CanonicalWorkerTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { authenticatedRunEdit } from "../commands/command-replay.js";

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
    || canonicalJsonStringify(entry.command) !== canonicalJsonStringify(audit.request)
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

type ClaimFact = ReturnType<AuthorityRepositories["runStateFacts"]["list"]>[number];

function matchesClaim(repositories: AuthorityRepositories, run: RunRecord, row: ClaimFact, entry: NonNullable<ReturnType<typeof appliedLifecycleCommand>>) {
  const { command, applied, completedAt } = entry;
  const { runId, attempt } = run.envelope;
  if (command.operation !== "claim-next" || command.fence.kind !== "none" || applied.runId !== runId
    || applied.terminal !== undefined) return false;
  const request = CanonicalClaimNextRequestSchema.safeParse(command.request);
  return request.success && request.data.commandId === command.commandId && row.runId === runId && row.fact.kind === "claimed"
    && row.fact.workerId === request.data.workerId && row.fact.attempt === attempt
    && authenticateDescendantHome(repositories, run, request.data.workflow)
    && Date.parse(row.fact.at) >= Date.parse(command.recordedAt) && Date.parse(row.fact.at) <= Date.parse(completedAt);
}

export function parkClaimWorker(repositories: AuthorityRepositories, run: RunRecord, generation: number, parkVersion: number) {
  const { runId } = run.envelope;
  const versions = repositories.lifecycleJournal.claimVersions(runId);
  const claims = repositories.runStateFacts.list(runId).filter(row => row.fact.kind === "claimed");
  if (claims.length !== run.claimGeneration || versions.length !== claims.length || versions.filter(version => version < parkVersion).length !== generation) return undefined;
  for (const [index, version] of versions.entries()) {
    const owner = repositories.lifecycleJournal.findRunRevision(runId, version);
    const entry = owner && appliedLifecycleCommand(repositories, owner.commandId, owner);
    const row = claims[index];
    if (!entry || !row || entry.applied.appliedVersion !== version || version <= (versions[index - 1] ?? 1)) return undefined;
    if (!matchesClaim(repositories, run, row, entry)) return undefined;
  }
  const fact = claims[generation - 1]?.fact;
  return fact?.kind === "claimed" ? fact.workerId : undefined;
}

function revision(repositories: AuthorityRepositories, runId: string, owner: ParkCommand, range: Range) {
  const entry = appliedLifecycleCommand(repositories, owner.commandId, owner);
  if (!entry || entry.applied.runId !== runId || entry.applied.appliedVersion !== range.version
    || entry.applied.terminal !== undefined || !sameContinuation(entry.applied.continuation, range.continuation)) return undefined;
  return entry;
}

function claimOwner(repositories: AuthorityRepositories, run: RunRecord, owner: ParkCommand, range: Range) {
  const entry = revision(repositories, run.envelope.runId, owner, range);
  if (!entry) return undefined;
  const generation = repositories.lifecycleJournal.claimVersions(run.envelope.runId).indexOf(range.version) + 1;
  const row = repositories.runStateFacts.list(run.envelope.runId).filter(item => item.fact.kind === "claimed")[generation - 1];
  if (!row || row.fact.kind !== "claimed" || !matchesClaim(repositories, run, row, entry)) return undefined;
  return { workerId: row.fact.workerId, claimGeneration: generation, claimedAt: row.fact.at };
}

type Phase = "claimed" | "validating" | "running" | "node";

type Progress = { claim: Claim; phase: Phase; workerVersion: number; pause: ReturnType<typeof interruptEdit>; interrupted: boolean };

function matchesTransition(commandId: string, runId: string, generation: number, range: { workerVersion: number; version: number }) {
  for (let version = range.workerVersion; version < range.version; version++) {
    if (commandId === lifecycleCommandId("executor-transition", { runId, generation, version })) return true;
  }
  return false;
}

function workerPhase(run: RunRecord, owner: ParkCommand, claim: Claim, current: Progress & { version: number }): Phase | undefined {
  const { commandId } = owner, { runId, startAt } = run.envelope;
  const parsed = CanonicalWorkerTransitionRequestSchema.safeParse(owner.request);
  if (!parsed.success || owner.operation !== "worker-transition"
    || !matchesTransition(commandId, runId, claim.claimGeneration, current)) return undefined;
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

function operatorPause(repositories: AuthorityRepositories, run: RunRecord, claim: Claim, edit: NonNullable<ReturnType<typeof interruptEdit>>) {
  const { runId, expectedVersion, commandId } = edit.request;
  const sources = repositories.commands.listRunPauses(runId, expectedVersion);
  const source = sources.length === 1 ? sources[0] : undefined;
  if (!source || source.requestedBy !== LOCAL_OPERATOR_ACTOR_ID) return false;
  if (source.family === "run") return source.type === "pause" && authenticatedRunEdit(repositories, source, runId, expectedVersion + 1)
    && commandId === lifecycleCommandId("operator-pause", source.commandId);
  const audit = repositories.commandAudits.findByCommand(source.commandId);
  if (audit?.result.state !== "applied" || audit.result.commandId !== source.commandId
    || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(source)) return false;
  const changes = audit.versionChanges.filter(({ target }) => target.family === "run" && target.runId === runId);
  const target = { family: "run", runId };
  if (canonicalJsonStringify(changes) !== canonicalJsonStringify([{ target, before: expectedVersion, after: expectedVersion + 1 }])) return false;
  return matchesPauseSource(repositories, run, claim, { source, request: edit.request, affected: canonicalJsonStringify(audit.result.affectedTargets) });
}

function matchesPauseSource(repositories: AuthorityRepositories, run: RunRecord, claim: Claim,
  { source, request, affected }: { source: CommandRequest; request: NonNullable<ReturnType<typeof interruptEdit>>["request"]; affected: string }) {
  const { runId, expectedVersion, commandId } = request;
  if (source.family === "application" && source.type === "pause-all") {
    const targets = source.payload.targets.filter(target => target.runId === runId);
    return source.source === "dashboard" && targets.length === 1 && targets[0]?.expectedVersion === expectedVersion
      && commandId === stopPauseCommandId(root => lifecycleCommandId("application-pause", { commandId: source.commandId, runId: root }), run, id => repositories.runs.get(id))
      && affected === canonicalJsonStringify([{ family: "application", runtimeGeneration: source.target.runtimeGeneration }]);
  }
  return source.family === "worker-browser" && source.type === "pause-worker" && source.target.workerId === claim.workerId
    && authenticateDescendantHome(repositories, run, source.target.workflowId)
    && commandId === lifecycleCommandId("worker-pause", { workerId: claim.workerId, runId, claimGeneration: claim.claimGeneration })
    && affected === canonicalJsonStringify([{ family: "worker-browser", workerId: claim.workerId }, { family: "run", runId }]);
}

function claimedInterrupt(repositories: AuthorityRepositories, run: RunRecord, version: number, progress: Progress) {
  const { runId } = run.envelope;
  const edit = interruptEdit(repositories, runId, version, "pause");
  if (!edit) return false;
  if (progress.pause) {
    if (edit.request.origin !== undefined) return false;
    const sources = repositories.commands.listRunResumes(runId, version - 1)
      .filter(source => authenticatedRunEdit(repositories, source, runId, version) && source.type === "resume");
    const source = sources.length === 1 ? sources[0] : undefined;
    if (!source || lifecycleCommandId("operator-resume", source.commandId) !== edit.request.commandId) return false;
    progress.pause = undefined;
  } else {
    if ((edit.request.origin ?? "operator") === "operator" && !operatorPause(repositories, run, progress.claim, edit)) return false;
    progress.interrupted = true;
    progress.pause = edit;
  }
  return true;
}

function matchesRelease(commandId: string, runId: string, generation: number, { pause, interrupted }: Progress) {
  return interrupted && commandId === lifecycleCommandId("executor-pause", { runId, generation, ...(pause ? { commandId: pause.request.commandId } : {}) });
}

export function claimedPause(repositories: AuthorityRepositories, run: RunRecord, owner: ParkCommand, range: Range) {
  const claim = claimOwner(repositories, run, owner, range);
  if (!claim) return undefined;
  const { runId } = run.envelope, generation = claim.claimGeneration;
  const progress: Progress = { claim, phase: "claimed", workerVersion: range.version, pause: undefined, interrupted: false };
  for (let version = range.version + 1; version <= range.through; version++) {
    const command = repositories.lifecycleJournal.findRunRevision(runId, version, progress.pause !== undefined);
    if (!command || !revision(repositories, runId, command, { ...range, version })) return undefined;
    if (command.operation === "pause") {
      if (!claimedInterrupt(repositories, run, version, progress)) return undefined;
      continue;
    }
    if (!ownsClaim(command, runId, claim)) return undefined;
    if (command.operation === "acknowledge-pause") {
      if (!matchesRelease(command.commandId, runId, generation, progress)) return undefined;
      return { version, generation, pause: progress.pause };
    }
    if (command.operation !== "renew-claim") {
      const next = workerPhase(run, command, claim, { ...progress, version });
      if (!next) return undefined;
      progress.phase = next;
    }
    progress.workerVersion = version;
  }
  return undefined;
}
