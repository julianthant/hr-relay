import type { ClaimPark, CheckClaim } from "./held-check-replays.js";
import { provedCheckPrefix, type CheckAnswer } from "./held-check-prefix.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { captureDelegationResume, delegationResumeCommandId } from "../../storage/sqlite/delegation-retry-lineage.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import type { RunRecord } from "../../../models/run/record.js";
import { descendantPauseCommandId, stopPauseCommandId } from "../../../rules/commands/lifecycle-command-id.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateDescendantHome } from "../../storage/sqlite/delegation-authority.js";
import { CanonicalClaimNextRequestSchema, CanonicalPauseRequestSchema, CanonicalTransitionRequestSchema, CanonicalWorkerTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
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
type Range = { parked: ClaimPark | undefined; answer: CheckAnswer; descriptor: AnyWorkflowDescriptor | undefined;
  version: number; through: number; continuation: Applied["continuation"] };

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

type Progress = { entered?: string; validating?: string; running?: string; nodes: string[]; claim: Claim; phase: Phase;
  stopped?: boolean; workerVersion: number; pause: ReturnType<typeof interruptEdit>; interrupted: boolean };

function matchesTransition(commandId: string, runId: string, generation: number, range: { workerVersion: number; version: number }) {
  for (let version = range.workerVersion; version < range.version; version++) {
    if (commandId === lifecycleCommandId("executor-transition", { runId, generation, version })) return true;
  }
  return false;
}

function workerPhase(run: RunRecord, owner: ParkCommand, current: Progress, version: number): Phase | undefined {
  const { commandId } = owner, { runId } = run.envelope, { claim, workerVersion } = current;
  const parsed = CanonicalWorkerTransitionRequestSchema.safeParse(owner.request);
  if (!parsed.success || owner.operation !== "worker-transition"
    || !matchesTransition(commandId, runId, claim.claimGeneration, { workerVersion, version })) return undefined;
  const { lifecycle } = parsed.data;
  if (lifecycle.state !== "validating" && lifecycle.state !== "running" || lifecycle.workerId !== claim.workerId
    || lifecycle.claimedAt !== claim.claimedAt || Date.parse(lifecycle.heartbeatAt) < Date.parse(claim.claimedAt)) return undefined;
  if (lifecycle.state === "validating") {
    current.validating = lifecycle.heartbeatAt;
    return current.phase === "claimed" ? "validating" : undefined;
  }
  if (lifecycle.currentNodeId === undefined) {
    current.running = lifecycle.heartbeatAt;
    return current.phase === "validating" ? "running" : undefined;
  }
  if (current.phase !== "running" && current.phase !== "node") return undefined;
  current.entered = lifecycle.heartbeatAt;
  current.nodes.push(lifecycle.currentNodeId);
  return "node";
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

function applicationPauseId(repositories: AuthorityRepositories, run: RunRecord, commandId: string) {
  return stopPauseCommandId(root => lifecycleCommandId("application-pause", { commandId, runId: root }), run, id => repositories.runs.get(id));
}

export function authenticatedPause(repositories: AuthorityRepositories, run: RunRecord, claim: Claim | undefined, edit: NonNullable<ReturnType<typeof interruptEdit>>) {
  const { runId, expectedVersion, commandId } = edit.request;
  if (edit.request.origin === "sign-out") return true;
  const sources = repositories.commands.listRunPauses(runId, expectedVersion);
  const shutdown = edit.request.origin === "shutdown";
  if (shutdown && !sources.length) return !repositories.commands.listRunPauses(runId, expectedVersion, false)
    .some(source => applicationPauseId(repositories, run, source.commandId) === commandId);
  const source = sources.length === 1 ? sources[0] : undefined;
  if (!source || source.requestedBy !== LOCAL_OPERATOR_ACTOR_ID || shutdown !== (source.type === "pause-all-and-quit")) return false;
  if (source.family === "run") return source.type === "pause" && authenticatedRunEdit(repositories, source, runId, expectedVersion + 1)
    && commandId === lifecycleCommandId("operator-pause", source.commandId);
  return auditedPause(repositories, run, claim, { source, request: edit.request });
}

function auditedPause(repositories: AuthorityRepositories, run: RunRecord, claim: Claim | undefined,
  { source, request }: { source: CommandRequest; request: Interrupt["request"] }) {
  const { runId, expectedVersion } = request;
  const audit = repositories.commandAudits.findByCommand(source.commandId);
  if (audit?.result.state !== "applied" || audit.result.commandId !== source.commandId
    || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(source)) return false;
  const changes = audit.versionChanges.filter(({ target }) => target.family === "run" && target.runId === runId);
  const target = { family: "run", runId };
  if (canonicalJsonStringify(changes) !== canonicalJsonStringify([{ target, before: expectedVersion, after: expectedVersion + 1 }])) return false;
  return matchesPauseSource(repositories, run, claim, { source, request, affected: canonicalJsonStringify(audit.result.affectedTargets) });
}

function matchesPauseSource(repositories: AuthorityRepositories, run: RunRecord, claim: Claim | undefined,
  { source, request, affected }: { source: CommandRequest; request: NonNullable<ReturnType<typeof interruptEdit>>["request"]; affected: string }) {
  const { runId, expectedVersion, commandId } = request;
  if (source.family === "application") {
    const targets = source.payload.targets.filter(target => target.runId === runId);
    return source.source === "dashboard" && targets.length === 1 && targets[0]?.expectedVersion === expectedVersion
      && commandId === applicationPauseId(repositories, run, source.commandId)
      && affected === canonicalJsonStringify([{ family: "application", runtimeGeneration: source.target.runtimeGeneration }]);
  }
  return claim !== undefined && source.family === "worker-browser" && source.type === "pause-worker" && source.target.workerId === claim.workerId
    && authenticateDescendantHome(repositories, run, source.target.workflowId)
    && commandId === lifecycleCommandId("worker-pause", { workerId: claim.workerId, runId, claimGeneration: claim.claimGeneration })
    && affected === canonicalJsonStringify([{ family: "worker-browser", workerId: claim.workerId }, { family: "run", runId }]);
}

function claimedInterrupt(repositories: AuthorityRepositories, run: RunRecord, version: number, progress: Progress) {
  const { runId } = run.envelope;
  const edit = interruptEdit(repositories, runId, version, "pause");
  if (!edit) return false;
  if (progress.pause) {
    if (!provedResume(repositories, run, progress.pause, edit)) return false;
    progress.pause = undefined;
  } else {
    if (!authenticatedPause(repositories, run, progress.claim, edit)) return false;
    progress.interrupted = true;
    progress.pause = edit;
  }
  return true;
}

function matchesRelease(commandId: string, runId: string, generation: number, { pause, interrupted }: Progress) {
  return interrupted && commandId === lifecycleCommandId("executor-pause", { runId, generation, ...(pause ? { commandId: pause.request.commandId } : {}) });
}

function authenticatedStop(repositories: AuthorityRepositories, runId: string, command: ParkCommand, version: number) {
  const parsed = CanonicalTransitionRequestSchema.safeParse(command.request);
  if (!parsed.success || !("cancellationSource" in parsed.data) || !parsed.data.cancellationSource) return false;
  const { commandId, rootRunId } = parsed.data.cancellationSource;
  const expectedVersion = version - 1;
  const source = repositories.commands.get(commandId);
  if (rootRunId !== runId || source?.family !== "run" || source.type !== "cancel" || source.commandId !== commandId
    || source.source !== "dashboard" || source.requestedBy !== LOCAL_OPERATOR_ACTOR_ID
    || source.target.runId !== runId || source.target.expectedVersion !== expectedVersion) return false;
  return matchesStopAudit(repositories, command, source, version);
}

function matchesStopAudit(repositories: AuthorityRepositories, command: ParkCommand, source: Extract<CommandRequest, { family: "run" }>, version: number) {
  const { commandId } = source, { runId, expectedVersion } = source.target;
  const audit = repositories.commandAudits.findByCommand(commandId);
  if (audit?.result.state !== "applied" || audit.result.commandId !== commandId || audit.affectedDependencyIds.length
    || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(source)) return false;
  const target = { family: "run", runId };
  const lifecycle = { state: "terminal", outcome: "cancelled", endedAt: audit.completedAt };
  const request = { commandId: command.commandId, runId, expectedVersion, lifecycle, cancellationSource: { commandId, rootRunId: runId } };
  return command.fence.kind === "version" && command.fence.expectedVersion === expectedVersion
    && command.commandId === lifecycleCommandId("operator-cancel", { commandId, runId })
    && canonicalJsonStringify(command.request) === canonicalJsonStringify(request)
    && canonicalJsonStringify(audit.result.affectedTargets) === canonicalJsonStringify([target])
    && canonicalJsonStringify(audit.versionChanges) === canonicalJsonStringify([{ target, before: expectedVersion, after: version }]);
}

function claimRevision(repositories: AuthorityRepositories, runId: string, progress: Progress, range: Range) {
  const command = repositories.lifecycleJournal.findRunRevision(runId, range.version, progress.pause !== undefined);
  if (!command || !revision(repositories, runId, command, range)) return undefined;
  const parked = range.parked !== undefined && range.version === range.through;
  if (parked) return { command, parked };
  if (progress.stopped && command.operation !== "renew-claim") return undefined;
  if (command.operation === "transition") {
    if (!range.answer.absent || progress.pause || !authenticatedStop(repositories, runId, command, range.version)) return undefined;
    progress.stopped = true;
  } else if (command.operation !== "pause" && !ownsClaim(command, runId, progress.claim)) return undefined;
  return { command, parked };
}

function advancesClaim(run: RunRecord, command: ParkCommand, progress: Progress, version: number) {
  if (command.operation !== "renew-claim") {
    const next = workerPhase(run, command, progress, version);
    if (!next) return false;
    progress.phase = next;
  }
  progress.workerVersion = version;
  return true;
}

function provedRelease(repositories: AuthorityRepositories, run: RunRecord, progress: Progress, { range, parked, command }: { range: Range; parked: boolean; command: ParkCommand }) {
  const generation = progress.claim.claimGeneration, runId = run.envelope.runId;
  const release = parked && range.parked ? range.parked : "pause";
  if (progress.stopped ? release !== "stopped" && release !== "interrupted" : release === "stopped") return false;
  const answer: CheckClaim = { ...range.answer, release, continuation: range.continuation,
    validating: progress.validating, running: progress.running, released: command.recordedAt };
  if (!parked && !matchesRelease(command.commandId, runId, generation, progress)) return false;
  return provedCheckPrefix(repositories, run, range.descriptor, { generation, nodes: progress.nodes, answer, parked, entered: progress.entered });
}

export function checkClaimRelease(repositories: AuthorityRepositories, run: RunRecord, owner: ParkCommand, range: Range) {
  const claim = claimOwner(repositories, run, owner, range);
  if (!claim) return undefined;
  const { runId } = run.envelope, generation = claim.claimGeneration;
  const progress: Progress = { nodes: [], claim, phase: "claimed", workerVersion: range.version, pause: undefined, interrupted: false };
  for (let version = range.version + 1; version <= range.through; version++) {
    const entry = claimRevision(repositories, runId, progress, { ...range, version });
    if (!entry) return undefined;
    const { command, parked } = entry;
    if (command.operation === "transition") continue;
    if (command.operation === "pause") {
      if (!claimedInterrupt(repositories, run, version, progress)) return undefined;
      continue;
    }
    if (parked || command.operation === "acknowledge-pause") {
      if (!provedRelease(repositories, run, progress, { range, parked, command })) return undefined;
      return { version, generation, pause: progress.pause, parked };
    }
    if (!advancesClaim(run, command, progress, version)) return undefined;
  }
  return undefined;
}

type Interrupt = NonNullable<ReturnType<typeof interruptEdit>>;
type ResumeAudit = NonNullable<ReturnType<AuthorityRepositories["commandAudits"]["findByCommand"]>>;

function resumeAudit(repositories: AuthorityRepositories, edit: Interrupt) {
  const { runId, expectedVersion } = edit.request;
  const sources = repositories.commands.listRunResumes(runId, expectedVersion, true);
  const source = sources.length === 1 ? sources[0] : undefined;
  if (!source || source.requestedBy !== LOCAL_OPERATOR_ACTOR_ID || edit.request.origin !== undefined) return undefined;
  const audit = repositories.commandAudits.findByCommand(source.commandId);
  if (!audit || audit.result.state !== "applied" || audit.result.commandId !== source.commandId || audit.affectedDependencyIds.length
    || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(source)) return undefined;
  const changes = audit.versionChanges;
  const targets = changes.map(change => change.target);
  if (new Set(targets.map(target => canonicalJsonStringify(target))).size !== targets.length
    || changes.some(change => change.target.family !== "run" || change.after !== change.before + 1)
    || !changes.some(change => change.target.family === "run" && change.target.runId === runId && change.before === expectedVersion)) return undefined;
  const scope = source.family === "worker-browser" && source.type === "resume-worker" ? [{ family: "worker-browser", workerId: source.target.workerId }, ...targets] : targets;
  return canonicalJsonStringify(audit.result.affectedTargets) === canonicalJsonStringify(scope) ? audit : undefined;
}

function currentPause(repositories: AuthorityRepositories, runId: string, version: number) {
  const prior = repositories.lifecycleJournal.findRunPause(runId, version)?.result;
  if (prior?.kind !== "run") return undefined;
  const lastResume = repositories.lifecycleJournal.findRunResume(runId, version)?.result;
  if (lastResume?.kind === "run" && lastResume.appliedVersion >= prior.appliedVersion) return undefined;
  return interruptEdit(repositories, runId, prior.appliedVersion, "pause");
}

function resumedMember(repositories: AuthorityRepositories, run: RunRecord, pause: Interrupt, after: number) {
  const { runId, attempt } = run.envelope;
  const settled = interruptEdit(repositories, runId, after, "resume");
  if (settled) {
    const source = settled.applied.continuation?.sources.find(item => item.runId === runId);
    return source?.version === after - 1 && source.attempt === attempt && settled.request.origin === undefined ? settled.request.commandId : undefined;
  }
  const withdrawal = interruptEdit(repositories, runId, after, "pause");
  return withdrawal && withdrawal.request.origin === undefined && sameContinuation(withdrawal.applied.continuation, pause.applied.continuation)
    ? withdrawal.request.commandId : undefined;
}

function rootResume(repositories: AuthorityRepositories, audit: ResumeAudit) {
  const source = audit.request;
  if (source.family !== "run" || source.type !== "resume") return undefined;
  const { runId, expectedVersion } = source.target;
  const first = audit.versionChanges[0];
  if (first?.target.family !== "run" || first.target.runId !== runId || first.before !== expectedVersion) return undefined;
  const root = repositories.runs.get(runId);
  if (!root || root.envelope.parent || repositories.commands.parentId(source.commandId) !== null || source.source.startsWith("assistant")
    || repositories.assistantAuthorization.actionByCommand(source.commandId) !== undefined) return undefined;
  const pause = currentPause(repositories, runId, expectedVersion);
  const evidence = captureDelegationResume(repositories, runId);
  if (!pause || !evidence || resumedMember(repositories, root, pause, first.after) !== delegationResumeCommandId(source.commandId, evidence)) return undefined;
  return { root, pauseId: pause.request.commandId };
}

function descendantResume(repositories: AuthorityRepositories, tree: NonNullable<ReturnType<typeof rootResume>>,
  change: ResumeAudit["versionChanges"][number], commandId: string) {
  if (change.target.family !== "run") return false;
  const id = change.target.runId;
  const child = repositories.runs.get(id);
  if (!child?.envelope.parent || !authenticateDescendantHome(repositories, child, tree.root.envelope.workflow)) return false;
  const rootPause = (owner: string) => owner === tree.root.envelope.runId ? tree.pauseId : owner;
  const expected = descendantPauseCommandId(tree.pauseId, id);
  if (stopPauseCommandId(rootPause, child, key => repositories.runs.get(key)) !== expected) return false;
  const prior = currentPause(repositories, id, change.before);
  return prior?.request.commandId === expected
    && resumedMember(repositories, child, prior, change.after) === lifecycleCommandId("delegated-resume", { commandId, runId: id });
}

function treeResume(repositories: AuthorityRepositories, audit: ResumeAudit, pause: Interrupt, edit: Interrupt) {
  const tree = rootResume(repositories, audit);
  if (!tree) return false;
  const { runId } = edit.request;
  const expected = runId === tree.root.envelope.runId ? tree.pauseId : descendantPauseCommandId(tree.pauseId, runId);
  return pause.request.commandId === expected
    && audit.versionChanges.slice(1).every(change => descendantResume(repositories, tree, change, audit.request.commandId));
}

export function provedResume(repositories: AuthorityRepositories, run: RunRecord, pause: Interrupt, edit: Interrupt) {
  const audit = resumeAudit(repositories, edit);
  if (!audit) return false;
  const source = audit.request, { runId, commandId } = edit.request;
  if (source.family === "worker-browser" && source.type === "resume-worker") {
    const { workerId, workflowId } = source.target;
    return audit.versionChanges.every(({ target, before, after }) => {
      if (target.family !== "run") return false;
      const id = target.runId;
      const member = id === runId ? run : repositories.runs.get(id);
      const previous = currentPause(repositories, id, before);
      if (!member || !previous || !authenticateDescendantHome(repositories, member, workflowId)) return false;
      const claimGeneration = repositories.lifecycleJournal.claimVersions(id).filter(version => version < previous.applied.appliedVersion).length;
      const pauseId = lifecycleCommandId("worker-pause", { workerId, runId: id, claimGeneration });
      const resumeId = lifecycleCommandId("worker-resume", { commandId: source.commandId, runId: id });
      return previous.request.commandId === pauseId
        && resumedMember(repositories, member, previous, after) === resumeId && interruptEdit(repositories, id, after, "resume") !== undefined
        && (id !== runId || pause.request.commandId === pauseId && commandId === resumeId);
    });
  }
  if (source.family !== "run" || source.type !== "resume") return false;
  if (audit.versionChanges.length > 1) return treeResume(repositories, audit, pause, edit);
  const evidence = captureDelegationResume(repositories, runId);
  return source.target.runId === runId && source.target.expectedVersion === edit.request.expectedVersion
    && evidence !== undefined && commandId === delegationResumeCommandId(source.commandId, evidence);
}
